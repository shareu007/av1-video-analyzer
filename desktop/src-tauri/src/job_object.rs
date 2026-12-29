//! Process tree lifetime guard backed by a Windows Job Object.
//!
//! On Windows, every spawned Node.js backend process (and all of its
//! grandchildren such as `worker_threads`, `ffmpeg.exe`, `ffprobe.exe`, and
//! optional native workers) is assigned to a Job Object configured with
//! `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. When the desktop host exits cleanly or
//! terminates unexpectedly, the OS kernel guarantees the entire process tree is
//! torn down with zero orphan processes.

use std::process::Child;

#[cfg(windows)]
mod platform {
    use std::mem::size_of;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::ptr;

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    #[derive(Debug)]
    pub struct JobObject {
        handle: HANDLE,
    }

    // SAFETY: A Win32 Job Object HANDLE is a process-wide kernel object handle
    // that can safely be held across threads and closed via `CloseHandle`.
    unsafe impl Send for JobObject {}
    unsafe impl Sync for JobObject {}

    impl JobObject {
        pub fn new_kill_on_close() -> Result<Self, String> {
            // SAFETY: Passing null security attributes and null name creates an
            // anonymous job object owned by the current process.
            let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if handle.is_null() {
                return Err(format!(
                    "CreateJobObjectW failed: {}",
                    std::io::Error::last_os_error()
                ));
            }

            // SAFETY: Zero-initializing the C struct is valid for Win32 POD structs.
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            // SAFETY: `handle` is a valid job object handle and `info` matches
            // `JobObjectExtendedLimitInformation`.
            let ok = unsafe {
                SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };

            if ok == 0 {
                let err = std::io::Error::last_os_error();
                // SAFETY: Close the handle we just created before returning error.
                unsafe { CloseHandle(handle) };
                return Err(format!("SetInformationJobObject failed: {err}"));
            }

            Ok(Self { handle })
        }

        pub fn assign_child(&self, child: &Child) -> Result<(), String> {
            let process_handle = child.as_raw_handle() as HANDLE;
            // SAFETY: `self.handle` is a valid job object handle and
            // `process_handle` is a live child process handle borrowed from `child`.
            let ok = unsafe { AssignProcessToJobObject(self.handle, process_handle) };
            if ok == 0 {
                return Err(format!(
                    "AssignProcessToJobObject failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
            Ok(())
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                // SAFETY: `self.handle` is owned exclusively by this struct and
                // closed once on Drop.
                unsafe {
                    CloseHandle(self.handle);
                }
                self.handle = ptr::null_mut();
            }
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use std::process::Child;

    #[derive(Debug, Default)]
    pub struct JobObject;

    impl JobObject {
        pub fn new_kill_on_close() -> Result<Self, String> {
            Ok(Self)
        }

        pub fn assign_child(&self, _child: &Child) -> Result<(), String> {
            Ok(())
        }
    }
}

pub use platform::JobObject;

/// Creates a kill-on-close Job Object and binds `child` to it.
///
/// On Windows 8+, nested job objects are supported natively. If a restricted
/// host environment prevents job assignment, returns `Err` so the caller can
/// log the warning while still managing explicit child termination on exit.
pub fn attach_child_to_job(child: &Child) -> Result<JobObject, String> {
    let job = JobObject::new_kill_on_close()?;
    job.assign_child(child)?;
    Ok(job)
}

#[cfg(test)]
mod tests {
    use super::JobObject;

    #[test]
    fn creates_job_object_cleanly() {
        let job = JobObject::new_kill_on_close();
        assert!(job.is_ok(), "JobObject creation should succeed: {job:?}");
    }
}
