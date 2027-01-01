// 子进程托管（Windows Job Object）：Node 仍负责 spawn 与 stdio，本模块只接管生命周期——
// 每个被托管子进程放进独立 Job Object（KILL_ON_JOB_CLOSE）：
//   1) terminateProcessTree(pid)：TerminateJobObject 原子结束整棵进程树（替代 taskkill /T /F 与 netstat 轮询）；
//   2) 主进程退出/崩溃时句柄由系统关闭，Job 内所有子进程随之终止，不留孤儿；
//   3) releaseProcess(pid)：父进程自然退出后关闭 Job 句柄（残余子进程同样被清理）。
// 非 Windows 或 API 失败时返回 false，由调用方沿用原有清理逻辑。
use napi_derive::napi;

#[cfg(windows)]
mod imp {
    use std::collections::HashMap;
    use std::sync::Mutex;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE};

    static JOBS: Mutex<Option<HashMap<u32, isize>>> = Mutex::new(None);

    unsafe fn create_kill_on_close_job() -> HANDLE {
        let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
        if job.is_null() {
            return std::ptr::null_mut();
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const std::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            CloseHandle(job);
            return std::ptr::null_mut();
        }
        job
    }

    pub fn manage(pid: u32) -> bool {
        unsafe {
            let job = create_kill_on_close_job();
            if job.is_null() {
                return false;
            }
            let proc = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
            if proc.is_null() {
                CloseHandle(job);
                return false;
            }
            let ok = AssignProcessToJobObject(job, proc);
            CloseHandle(proc);
            if ok == 0 {
                CloseHandle(job);
                return false;
            }
            let mut guard = JOBS.lock().unwrap_or_else(|e| e.into_inner());
            let map = guard.get_or_insert_with(HashMap::new);
            if let Some(old) = map.insert(pid, job as isize) {
                // 同 PID 旧句柄（极少见）：只关句柄，不主动终止
                CloseHandle(old as HANDLE);
            }
            true
        }
    }

    pub fn terminate_tree(pid: u32) -> bool {
        let job = {
            let mut guard = JOBS.lock().unwrap_or_else(|e| e.into_inner());
            match guard.as_mut().and_then(|m| m.remove(&pid)) {
                Some(h) => h,
                None => return false,
            }
        };
        unsafe {
            let job = job as HANDLE;
            let ok = TerminateJobObject(job, 1);
            CloseHandle(job);
            ok != 0
        }
    }

    pub fn release(pid: u32) {
        let job = {
            let mut guard = JOBS.lock().unwrap_or_else(|e| e.into_inner());
            guard.as_mut().and_then(|m| m.remove(&pid))
        };
        if let Some(h) = job {
            unsafe { CloseHandle(h as HANDLE); }
        }
    }

    /// 终止并释放所有托管 Job（应用退出前统一清理），返回处理的 Job 数
    pub fn terminate_all() -> u32 {
        let jobs: Vec<isize> = {
            let mut guard = JOBS.lock().unwrap_or_else(|e| e.into_inner());
            match guard.as_mut() {
                Some(m) => { let v: Vec<isize> = m.values().copied().collect(); m.clear(); v }
                None => Vec::new(),
            }
        };
        let mut n = 0u32;
        for h in jobs {
            unsafe {
                let job = h as HANDLE;
                TerminateJobObject(job, 1);
                CloseHandle(job);
            }
            n += 1;
        }
        n
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn manage(_pid: u32) -> bool { false }
    pub fn terminate_tree(_pid: u32) -> bool { false }
    pub fn release(_pid: u32) {}
    pub fn terminate_all() -> u32 { 0 }
}

/// 把指定 PID 的进程纳入独立 Job Object 托管（KILL_ON_JOB_CLOSE）
#[napi]
pub fn manage_process(pid: u32) -> bool {
    imp::manage(pid)
}

/// 原子终止被托管进程及其整棵进程树；未托管/失败返回 false
#[napi]
pub fn terminate_process_tree(pid: u32) -> bool {
    imp::terminate_tree(pid)
}

/// 进程自然退出后释放托管句柄（关闭 Job 会顺带清理残余子进程）
#[napi]
pub fn release_process(pid: u32) {
    imp::release(pid)
}

/// 终止并释放全部被托管进程（应用退出前统一清理），返回处理的托管 Job 数
#[napi]
pub fn terminate_all_managed() -> u32 {
    imp::terminate_all()
}

fn bind_ok(host: &str, port: u16) -> bool {
    std::net::TcpListener::bind((host, port)).is_ok()
}

/// OS 级端口占用探测：回环与通配地址都能成功 bind 才认为端口可用
#[napi]
pub fn probe_port_bindable(port: u32) -> bool {
    if port == 0 || port > 65535 {
        return false;
    }
    let p = port as u16;
    bind_ok("127.0.0.1", p) && bind_ok("0.0.0.0", p)
}

/// 从 start 起顺序查找第一个可绑定的空闲端口；找不到返回 0
#[napi]
pub fn find_free_port(start: u32, max_tries: Option<u32>) -> u32 {
    let tries = max_tries.unwrap_or(50).max(1);
    let mut p = start.max(1);
    let mut i = 0u32;
    while i < tries && p <= 65535 {
        if probe_port_bindable(p) {
            return p;
        }
        p += 1;
        i += 1;
    }
    0
}
