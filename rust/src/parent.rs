//! Ends this process when the one that started it is gone.
//!
//! A subprocess usually learns this from its stdin closing. That is not enough: another process
//! that inherited the pipe keeps it open, a mode may not read stdin, and cleaning up after it
//! closed can hang. This watches the process itself.

use std::time::Duration;

/// The process id to watch, set by the program that starts subprocesses.
pub const PARENT_PID_ENV: &str = "STAGEFORGE_PARENT_PID";

/// For the usual way out (stdin closed, `on_shutdown` hooks), before the process is ended.
const GRACE: Duration = Duration::from_secs(3);

/// Watches the process named by [`PARENT_PID_ENV`] from a thread of its own and, once it is gone,
/// ends this one. Does nothing without the variable: the program was started by hand.
pub fn exit_with_parent() {
    let Some(parent) = std::env::var(PARENT_PID_ENV)
        .ok()
        .and_then(|pid| pid.trim().parse::<u32>().ok())
        .filter(|pid| *pid > 1 && *pid != std::process::id())
    else {
        return;
    };
    // Now rather than in the thread, while the id is surely still the parent's.
    let watch = platform::Watch::new(parent);
    let _ = std::thread::Builder::new()
        .name("parent-watch".into())
        .spawn(move || {
            if !watch.wait() {
                return;
            }
            std::thread::sleep(GRACE);
            // No message: stderr is usually a pipe to the parent.
            std::process::exit(0);
        });
}

#[cfg(unix)]
mod platform {
    use std::os::raw::c_int;
    use std::os::unix::process::parent_id;
    use std::time::Duration;

    const POLL: Duration = Duration::from_secs(1);

    extern "C" {
        fn kill(pid: c_int, signal: c_int) -> c_int;
    }

    pub struct Watch {
        parent: u32,
        /// Started by it directly: a new parent then means it is gone, even if its id is reused.
        direct: bool,
    }

    impl Watch {
        pub fn new(parent: u32) -> Self {
            Self { parent, direct: parent_id() == parent }
        }

        fn gone(&self) -> bool {
            if self.direct {
                return parent_id() != self.parent;
            }
            // SAFETY: signal 0 only asks whether the process exists.
            let missing = unsafe { kill(self.parent as c_int, 0) } != 0;
            const ESRCH: i32 = 3;
            missing && std::io::Error::last_os_error().raw_os_error() == Some(ESRCH)
        }

        /// Blocks until the parent is gone. `false`: it cannot be watched.
        pub fn wait(&self) -> bool {
            while !self.gone() {
                std::thread::sleep(POLL);
            }
            true
        }
    }
}

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;

    const SYNCHRONIZE: u32 = 0x0010_0000;
    const INFINITE: u32 = u32::MAX;
    const WAIT_OBJECT_0: u32 = 0;
    const ERROR_INVALID_PARAMETER: i32 = 87;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
    }

    pub enum Watch {
        Handle(usize),
        Gone,
        Unknown,
    }

    impl Watch {
        pub fn new(parent: u32) -> Self {
            // SAFETY: plain call. The handle is kept for the life of this process, so Windows does
            // not give the id to another one.
            let handle = unsafe { OpenProcess(SYNCHRONIZE, 0, parent) };
            if !handle.is_null() {
                return Self::Handle(handle as usize);
            }
            match std::io::Error::last_os_error().raw_os_error() {
                Some(ERROR_INVALID_PARAMETER) => Self::Gone,
                _ => Self::Unknown,
            }
        }

        /// Blocks until the parent is gone. `false`: it cannot be watched.
        pub fn wait(&self) -> bool {
            match self {
                // SAFETY: the handle was opened with SYNCHRONIZE and is never closed.
                Self::Handle(handle) => unsafe {
                    WaitForSingleObject(*handle as *mut c_void, INFINITE) == WAIT_OBJECT_0
                },
                Self::Gone => true,
                Self::Unknown => false,
            }
        }
    }
}

#[cfg(not(any(unix, windows)))]
mod platform {
    pub struct Watch;

    impl Watch {
        pub fn new(_parent: u32) -> Self {
            Self
        }

        pub fn wait(&self) -> bool {
            false
        }
    }
}
