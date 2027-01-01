// WorkspaceIndex（M3/M4）：代码地图 + 代码搜索的统一原生句柄。
// 一个工作区一个实例；重活经 napi AsyncTask 在 libuv 线程池执行，不阻塞 Electron 主进程。
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use napi::{Env, Task};
use napi_derive::napi;
use rayon::prelude::*;
use crate::codemap::{
    collect_files, is_eligible, is_safe_inside, load_snapshot, prefix_keys,
    read_parse_file, rebuild_symbol_index, resolve_imports, save_snapshot,
    snapshot_path, to_rel, FileSkeleton, Neighbors, SymbolHit, SymbolIndex,
};
use crate::codesearch::{
    build_search_index, resync_search_index, search_code_index, CodeSearchHitNative, SearchIndex,
};

#[napi(object)]
pub struct CodeMapStatusNative {
    pub state: String,
    pub files_indexed: u32,
    pub total_files: u32,
    pub symbol_count: u32,
    pub built_at: Option<f64>,
    pub from_snapshot: bool,
    pub error: Option<String>,
}

#[napi(object)]
pub struct SearchState {
    pub built: bool,
    pub building: bool,
    pub indexed_chunks: u32,
}

#[napi(object)]
pub struct CodeSearchNative {
    pub results: Vec<CodeSearchHitNative>,
    pub low_confidence: bool,
}

pub(crate) struct WorkspaceState {
    pub root: PathBuf,
    pub snapshot_dir: PathBuf,
    pub files: Vec<FileSkeleton>,
    pub by_path: HashMap<String, usize>,
    pub sym: SymbolIndex,
    pub state: String,
    pub files_indexed: u32,
    pub total_files: u32,
    pub built_at: Option<f64>,
    pub from_snapshot: bool,
    pub error: Option<String>,
    pub search: SearchIndex,
}

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

fn status_of(st: &WorkspaceState) -> CodeMapStatusNative {
    let symbol_count: u32 = st.sym.map.values().map(|v| v.len() as u32).sum();
    CodeMapStatusNative {
        state: st.state.clone(), files_indexed: st.files_indexed, total_files: st.total_files,
        symbol_count, built_at: st.built_at, from_snapshot: st.from_snapshot, error: st.error.clone(),
    }
}

fn do_build(st: &mut WorkspaceState, cancel: Option<&Arc<AtomicBool>>, progress: &Option<crate::ops::ProgressFn>) -> bool {
    let is_cancelled = || cancel.map(|c| c.load(Ordering::SeqCst)).unwrap_or(false);
    // 全量重建后旧搜索索引必然过期：清空并保留 building 标记（排队中的构建任务会用新 files 重建）
    let was_building = st.search.building;
    st.search = SearchIndex::new();
    st.search.building = was_building;
    let rels = collect_files(&st.root);
    st.total_files = rels.len() as u32;
    st.files_indexed = 0;
    if is_cancelled() { return true; }
    crate::ops::emit_progress(progress, "parse", 0, Some(st.total_files));
    let dir_str = st.root.to_string_lossy().into_owned();
    let prev = load_snapshot(&st.snapshot_dir, &dir_str);
    st.from_snapshot = prev.is_some();
    let prev_map: HashMap<String, FileSkeleton> = prev
        .map(|(_, files)| files.into_iter().map(|f| (f.rel_path.clone(), f)).collect())
        .unwrap_or_default();
    let mut next: Vec<FileSkeleton> = Vec::with_capacity(rels.len());
    let mut to_parse: Vec<String> = Vec::new();
    for rel in rels {
        if is_cancelled() { return true; }
        let old = prev_map.get(&rel).or_else(|| st.by_path.get(&rel).and_then(|&i| st.files.get(i)));
        if let Some(old) = old {
            if let Ok(meta) = std::fs::metadata(st.root.join(&rel)) {
                let mtime = meta.modified().ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs_f64() * 1000.0).unwrap_or(-1.0);
                if mtime == old.mtime_ms && meta.len() as f64 == old.size {
                    next.push(old.clone());
                    st.files_indexed += 1;
                    continue;
                }
            }
        }
        to_parse.push(rel);
    }
    let parsed: Vec<Option<FileSkeleton>> = to_parse.par_iter()
        .map(|rel| read_parse_file(&st.root, rel))
        .collect();
    for p in parsed {
        if is_cancelled() { return true; }
        st.files_indexed += 1;
        if st.files_indexed % 64 == 0 || st.files_indexed == st.total_files {
            crate::ops::emit_progress(progress, "parse", st.files_indexed, Some(st.total_files));
        }
        if let Some(skel) = p { next.push(skel); }
    }
    resolve_imports(&mut next);
    let sym = rebuild_symbol_index(&next);
    st.by_path = next.iter().enumerate().map(|(i, f)| (f.rel_path.clone(), i)).collect();
    st.files = next;
    st.sym = sym;
    st.state = "ready".into();
    st.error = None;
    st.built_at = Some(now_ms());
    save_snapshot(&st.snapshot_dir, &dir_str, st.built_at.unwrap(), &st.files);
    crate::ops::emit_progress(progress, "parse", st.total_files, Some(st.total_files));
    false
}

fn apply_incremental(st: &mut WorkspaceState, rels: &[String]) -> bool {
    let mut dirty = false;
    for rel in rels {
        if !is_eligible(rel) { continue; }
        let abs = st.root.join(rel);
        let existing = st.by_path.get(rel).copied();
        if !abs.exists() {
            if let Some(i) = existing {
                st.files.remove(i);
                st.by_path.clear();
                for (k, idx) in st.files.iter().enumerate() { st.by_path.insert(idx.rel_path.clone(), k); }
                dirty = true;
            }
            continue;
        }
        let skel = match read_parse_file(&st.root, rel) { Some(s) => s, None => continue };
        if let Some(i) = existing {
            if st.files[i].hash == skel.hash { st.files[i] = skel; continue; }
            st.files[i] = skel;
        } else {
            st.by_path.insert(rel.clone(), st.files.len());
            st.files.push(skel);
        }
        dirty = true;
    }
    if dirty {
        resolve_imports(&mut st.files);
        st.sym = rebuild_symbol_index(&st.files);
        st.built_at = Some(now_ms());
    }
    dirty
}

pub struct BuildTask {
    inner: Arc<Mutex<WorkspaceState>>,
    cancel_id: Option<u32>,
    cancel: Option<Arc<AtomicBool>>,
    progress: Option<crate::ops::ProgressFn>,
}

impl Task for BuildTask {
    type Output = CodeMapStatusNative;
    type JsValue = CodeMapStatusNative;
    fn compute(&mut self) -> napi::Result<Self::Output> {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let cancelled = do_build(&mut st, self.cancel.as_ref(), &self.progress);
        if cancelled {
            st.state = "idle".into();
            st.error = Some("E_CANCELLED: 操作已取消".into());
        }
        let out = status_of(&st);
        crate::ops::unregister_cancel(self.cancel_id);
        Ok(out)
    }
    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

pub struct SearchBuildTask {
    inner: Arc<Mutex<WorkspaceState>>,
    cancel_id: Option<u32>,
    cancel: Option<Arc<AtomicBool>>,
    progress: Option<crate::ops::ProgressFn>,
}

impl Task for SearchBuildTask {
    type Output = u32;
    type JsValue = u32;
    fn compute(&mut self) -> napi::Result<Self::Output> {
        let mut st = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let root = st.root.clone();
        let files = st.files.clone();
        let mut idx = build_search_index(&root, &files, &self.progress, self.cancel.as_ref());
        idx.building = false;
        st.search = idx;
        let out = st.search.chunks.len() as u32;
        crate::ops::unregister_cancel(self.cancel_id);
        Ok(out)
    }
    fn resolve(&mut self, _env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(output)
    }
}

#[napi]
pub struct WorkspaceIndex {
    inner: Arc<Mutex<WorkspaceState>>,
}

impl WorkspaceIndex {
    /// 任务线程 panic 后 Mutex 会中毒；取回内部状态继续服务，避免整个句柄永久不可用
    fn lock_state(&self) -> MutexGuard<'_, WorkspaceState> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[napi]
impl WorkspaceIndex {
    #[napi(factory)]
    pub fn create(root: String, snapshot_dir: String) -> Self {
        let root = PathBuf::from(&root);
        let snapshot_dir = PathBuf::from(snapshot_dir);
        let sym = rebuild_symbol_index(&[]);
        Self { inner: Arc::new(Mutex::new(WorkspaceState {
            root, snapshot_dir, files: Vec::new(), by_path: HashMap::new(), sym,
            state: "idle".into(), files_indexed: 0, total_files: 0,
            built_at: None, from_snapshot: false, error: None,
            search: SearchIndex::new(),
        })) }
    }
    #[napi]
    pub fn build(
        &self,
        cancel_id: Option<u32>,
        on_progress: Option<crate::ops::ProgressFn>,
    ) -> napi::bindgen_prelude::AsyncTask<BuildTask> {
        {
            let mut st = self.lock_state();
            st.state = "building".into();
            st.error = None;
        }
        let cancel = crate::ops::register_cancel(cancel_id);
        napi::bindgen_prelude::AsyncTask::new(BuildTask {
            inner: self.inner.clone(), cancel_id, cancel, progress: on_progress,
        })
    }

    #[napi]
    pub fn status(&self) -> CodeMapStatusNative {
        status_of(&self.lock_state())
    }

    #[napi]
    pub fn symbol(&self, name: String, limit: Option<u32>) -> Vec<SymbolHit> {
        let st = self.lock_state();
        let cap = limit.unwrap_or(20).max(1).min(100) as usize;
        let q = name.to_lowercase();
        if q.is_empty() { return Vec::new(); }
        let mut out: Vec<SymbolHit> = st.sym.map.get(&q).cloned().unwrap_or_default();
        if out.len() < cap {
            match prefix_keys(&st.sym, &q) {
                Some(keys) => {
                    for key in keys {
                        if out.len() >= cap { break; }
                        if key == q { continue; }
                        if let Some(hits) = st.sym.map.get(&key) {
                            out.extend(hits.iter().take(cap - out.len()).cloned());
                        }
                    }
                }
                None => {
                    for key in &st.sym.keys {
                        if out.len() >= cap { break; }
                        if key != &q && key.starts_with(&q) {
                            if let Some(hits) = st.sym.map.get(key) {
                                out.extend(hits.iter().take(cap - out.len()).cloned());
                            }
                        }
                    }
                }
            }
        }
        out.truncate(cap);
        out
    }

    #[napi]
    pub fn skeleton(&self, rel_path: String) -> Option<FileSkeleton> {
        let st = self.lock_state();
        st.by_path.get(&rel_path.replace('\\', "/")).and_then(|&i| st.files.get(i).cloned())
    }

    #[napi]
    pub fn neighbors(&self, rel_path: String) -> Neighbors {
        let st = self.lock_state();
        let rel = rel_path.replace('\\', "/");
        let depends_on = st.by_path.get(&rel)
            .and_then(|&i| st.files.get(i))
            .map(|f| f.imports.iter().filter(|i| st.by_path.contains_key(*i)).cloned().collect())
            .unwrap_or_default();
        let depended_by = st.files.iter()
            .filter(|f| f.rel_path != rel && f.imports.contains(&rel))
            .map(|f| f.rel_path.clone())
            .collect();
        Neighbors { rel_path: rel, depends_on, depended_by }
    }

    #[napi]
    pub fn invalidate(&self, abs_paths: Vec<String>) -> bool {
        let mut st = self.lock_state();
        if st.state != "ready" { return false; }
        let dir = st.root.to_string_lossy().into_owned();
        let rels: Vec<String> = abs_paths.into_iter()
            .filter(|p| is_safe_inside(&dir, p))
            .map(|p| to_rel(&st.root, Path::new(&p)))
            .collect();
        if rels.is_empty() { false } else { apply_incremental(&mut st, &rels) }
    }

    #[napi]
    pub fn apply_changes(&self, rel_paths: Vec<String>) -> bool {
        let mut st = self.lock_state();
        apply_incremental(&mut st, &rel_paths)
    }

    #[napi]
    pub fn persist_snapshot(&self) {
        let st = self.lock_state();
        save_snapshot(&st.snapshot_dir, &st.root.to_string_lossy(), st.built_at.unwrap_or_else(now_ms), &st.files);
    }

    #[napi]
    pub fn remove_snapshot(&self) {
        let st = self.lock_state();
        let _ = std::fs::remove_file(snapshot_path(&st.snapshot_dir, &st.root.to_string_lossy()));
    }
    #[napi]
    pub fn search_state(&self) -> SearchState {
        let st = self.lock_state();
        SearchState {
            built: st.search.built, building: st.search.building,
            indexed_chunks: st.search.chunks.len() as u32,
        }
    }

    #[napi]
    pub fn start_search_build(
        &self,
        cancel_id: Option<u32>,
        on_progress: Option<crate::ops::ProgressFn>,
    ) -> napi::bindgen_prelude::AsyncTask<SearchBuildTask> {
        {
            let mut st = self.lock_state();
            st.search.building = true;
        }
        let cancel = crate::ops::register_cancel(cancel_id);
        napi::bindgen_prelude::AsyncTask::new(SearchBuildTask {
            inner: self.inner.clone(), cancel_id, cancel, progress: on_progress,
        })
    }

    #[napi]
    pub fn resync_search(&self) -> bool {
        let mut st = self.lock_state();
        if !st.search.built { return false; }
        let WorkspaceState { ref mut search, ref files, ref root, .. } = *st;
        let changed = resync_search_index(search, root, files);
        if changed { st.search.building = false; }
        changed
    }

    #[napi]
    pub fn search(&self, query: String, limit: u32) -> CodeSearchNative {
        let st = self.lock_state();
        let (results, low_confidence) = search_code_index(&st.search, &query, limit as usize);
        CodeSearchNative { results, low_confidence }
    }
}
