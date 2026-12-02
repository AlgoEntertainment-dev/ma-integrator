//! 子プロセスを、その子の子まで、まとめて確実に止めるための仕組み。
//!
//! - Windows：ジョブオブジェクトに入れる。止めるときは、ジョブごと終わらせる。
//!   「ジョブを閉じたら、中のプロセスを全部終わらせる」設定にしてあるので、このアプリが落ちても、子は残らない
//! - Unix：新しいプロセスグループで起動して、止めるときは、グループごと終わらせる
//!
//! 起動は、いつも「プログラムの場所＋引数の並び」で行う（シェルは通さない）。

use std::process::{Child, Command};

/// まとめて止められる、子プロセスの集まり
pub struct ProcessTree {
    #[cfg(windows)]
    job: windows::Win32::Foundation::HANDLE,
    #[cfg(unix)]
    pgid: i32,
}

// ジョブのハンドルは、どのスレッドから使ってもよい
unsafe impl Send for ProcessTree {}
unsafe impl Sync for ProcessTree {}

/// 起動の前に、コマンドに設定を足す（Unix：新しいプロセスグループにする。Windows：窓を出さない）
pub fn prepare(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW：黒い窓を出さない
        command.creation_flags(0x0800_0000);
    }
}

impl ProcessTree {
    /// 起動した子プロセスを、まとめて止められるようにする（`prepare` を通したコマンドで起動したもの）
    #[cfg(windows)]
    pub fn attach(child: &Child) -> Result<ProcessTree, String> {
        use std::os::windows::io::AsRawHandle;
        Self::attach_handle(child.as_raw_handle())
    }

    /// 0.6.18：プロセスのハンドルから（疑似端末で起動したシェル。std の Child ではないもの）
    #[cfg(windows)]
    pub fn attach_handle(handle: std::os::windows::io::RawHandle) -> Result<ProcessTree, String> {
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        use windows::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let job = CreateJobObjectW(None, None).map_err(|e| format!("job: {e}"))?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let set =
                SetInformationJobObject(job, JobObjectExtendedLimitInformation, &info as *const _ as *const core::ffi::c_void, std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32);
            let assigned = set.and_then(|_| AssignProcessToJobObject(job, HANDLE(handle)));
            if let Err(e) = assigned {
                let _ = CloseHandle(job);
                return Err(format!("job: {e}"));
            }
            Ok(ProcessTree { job })
        }
    }

    #[cfg(unix)]
    pub fn attach(child: &Child) -> Result<ProcessTree, String> {
        Ok(ProcessTree { pgid: child.id() as i32 })
    }

    /// 0.6.18：プロセスグループの番号から（疑似端末で起動したシェルは、新しいセッションの頭なので、その番号がグループの番号）
    #[cfg(unix)]
    pub fn from_group(pgid: i32) -> ProcessTree {
        ProcessTree { pgid }
    }

    /// 中のプロセスを、全部終わらせる（もう終わっていても、問題ない）
    pub fn kill(&self) {
        #[cfg(windows)]
        unsafe {
            let _ = windows::Win32::System::JobObjects::TerminateJobObject(self.job, 1);
        }
        #[cfg(unix)]
        unsafe {
            libc::killpg(self.pgid, libc::SIGKILL);
        }
    }
}

impl Drop for ProcessTree {
    fn drop(&mut self) {
        // 手放すときにも、残っているものを終わらせる
        self.kill();
        #[cfg(windows)]
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(self.job);
        }
    }
}
