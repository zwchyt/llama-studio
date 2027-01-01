// llama-studio-index：主进程局部原生索引内核（napi-rs）。
// 第一期 M1：文本核心（分词 / 知识库分块 / 块标题提取）。
// 第二期 M2：KbIndex（知识库 BM25 倒排索引与检索）+ WorkspaceIndex（代码地图/搜索，M3/M4）。
// 行为必须与 TS 实现逐字节一致，改动前先过差分测试。

mod chunker;
mod codemap;
mod codesearch;
mod fileops;
mod fsops;
mod grep;
mod knowledge;
mod ledger;
mod logparse;
mod logstore;
mod ops;
mod process;
mod stream;
mod tokenizer;
mod tokens;
mod trajectory;
mod workspace;

use napi::{Env, JsString};
use napi_derive::napi;

/// 原生 ABI 版本：TS 加载器据此拒绝不匹配的预编译产物。
#[napi]
pub fn abi_version() -> u32 {
    3
}

#[napi]
pub fn tokenize(text: String) -> Vec<String> {
    tokenizer::tokenize(&text)
}

#[napi]
pub fn chunk_text(text: String, opts_json: Option<String>) -> Vec<String> {
    chunker::chunk_text(&text, opts_json.as_deref())
}

fn build_utf16_string_array(env: &Env, chunks: &[Vec<u16>]) -> napi::Result<napi::Unknown<'static>> {
    use napi::sys;
    let raw_env = env.raw();
    let mut arr: sys::napi_value = std::ptr::null_mut();
    let st = unsafe { sys::napi_create_array_with_length(raw_env, chunks.len(), &mut arr) };
    if st != sys::Status::napi_ok {
        return Err(napi::Error::new(napi::Status::GenericFailure, "create array failed".to_string()));
    }
    for (i, c) in chunks.iter().enumerate() {
        let mut s: sys::napi_value = std::ptr::null_mut();
        let st = unsafe { sys::napi_create_string_utf16(raw_env, c.as_ptr(), c.len() as isize, &mut s) };
        if st != sys::Status::napi_ok {
            return Err(napi::Error::new(napi::Status::GenericFailure, "create string failed".to_string()));
        }
        let st = unsafe { sys::napi_set_element(raw_env, arr, i as u32, s) };
        if st != sys::Status::napi_ok {
            return Err(napi::Error::new(napi::Status::GenericFailure, "set element failed".to_string()));
        }
    }
    Ok(unsafe { napi::Unknown::from_raw_unchecked(raw_env, arr) })
}

/// UTF-16 码元直传版本：避免 JS ↔ Rust 的 UTF-8 转码（chunkText 默认路径）
#[napi]
pub fn chunk_text_utf16(env: Env, text: JsString, opts_json: Option<String>) -> napi::Result<napi::Unknown<'static>> {
    let utf16 = text.into_utf16()?;
    let raw = utf16.as_slice();
    let units = raw.strip_suffix(&[0]).unwrap_or(raw);
    let chunks = chunker::chunk_text_units(units, opts_json.as_deref());
    build_utf16_string_array(&env, &chunks)
}

#[napi]
pub fn derive_chunk_title(text: String) -> String {
    chunker::derive_chunk_title(&text)
}

/// 文本 token 估算（CJK 加权，与 shared/contextGuard.ts 逐位一致）
#[napi]
pub fn estimate_text_tokens(text: JsString) -> napi::Result<u32> {
    let utf16 = text.into_utf16()?;
    let raw = utf16.as_slice();
    let units = raw.strip_suffix(&[0]).unwrap_or(raw);
    Ok(tokens::estimate_units(units))
}

#[napi]
pub fn derive_chunk_title_utf16(text: JsString) -> napi::Result<String> {
    let utf16 = text.into_utf16()?;
    let raw = utf16.as_slice();
    let units = raw.strip_suffix(&[0]).unwrap_or(raw);
    let title = chunker::derive_chunk_title_units(units);
    Ok(chunker::from_units(&title))
}

#[napi]
pub fn create_kb_index() -> knowledge::KbIndex {
    knowledge::KbIndex::new()
}

#[napi]
pub fn create_workspace_index(root: String, snapshot_dir: String) -> workspace::WorkspaceIndex {
    workspace::WorkspaceIndex::create(root, snapshot_dir)
}

#[napi]
pub fn grep_search(
    opts: grep::GrepOptions,
    on_progress: Option<ops::ProgressFn>,
) -> napi::bindgen_prelude::AsyncTask<grep::GrepTask> {
    grep::grep_search_task(opts, on_progress)
}
