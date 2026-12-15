package main

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
)

// This binary targets x64. The Level1 union is 8-byte aligned in WTSINFOEXW.
type sessionInfo struct{ Level, Padding, SessionID, State, Flags uint32 }

var querySession = windows.NewLazySystemDLL("wtsapi32.dll").NewProc("WTSQuerySessionInformationW")

func unlocked(session uint32) bool {
	var info *sessionInfo
	var size uint32
	const wtsSessionInfoEx = 25
	ok, _, _ := querySession.Call(0, uintptr(session), wtsSessionInfoEx, uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&size)))
	if ok == 0 || info == nil {
		return false
	}
	defer windows.WTSFreeMemory(uintptr(unsafe.Pointer(info)))
	return uintptr(size) >= unsafe.Sizeof(*info) && info.Level == 1 && info.SessionID == session && info.State == windows.WTSActive && info.Flags == 1
}

func (paths installation) command(ctx context.Context) *exec.Cmd {
	dir := paths.workerDir
	python := filepath.Join(dir, "runtime", "Scripts", "python.exe")
	cmd := exec.CommandContext(ctx, python, "-I", "-B", filepath.Join(dir, "credentials.py"))
	cmd.Dir = dir
	// No client environment, working directory, or interpreter search path.
	system, _ := windows.GetSystemDirectory()
	cmd.Env = []string{"SystemRoot=" + filepath.Dir(system), "PATH=" + system}
	return cmd
}

// Children inherit this unnamed job. If SCM terminates the service abruptly,
// the kernel closes the service's only job handle and stops the worker too.
func bindWorkers() error {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return err
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	_, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits)))
	if err != nil {
		return err
	}
	// Handle lives for the life of this service process (not per request).
	return windows.AssignProcessToJobObject(job, windows.CurrentProcess())
}

type broker struct{ paths installation }

func (b broker) Execute(_ []string, events <-chan svc.ChangeRequest, changes chan<- svc.Status) (bool, uint32) {
	changes <- svc.Status{State: svc.StartPending}
	if !validRuntime(b.paths.workerDir) {
		return false, 4
	}
	if bindWorkers() != nil {
		return false, 1
	}
	h, err := listen()
	if err != nil {
		return false, 2
	}
	running := svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown | svc.AcceptSessionChange | svc.AcceptPowerEvent}
	changes <- running
	for {
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func(handle windows.Handle) {
			defer close(done)
			if accept(ctx, handle) != nil || !b.paths.trustedClient(handle) {
				windows.CloseHandle(handle)
				return
			}
			serve(ctx, os.NewFile(uintptr(handle), "fido-service"), b.paths.command)
		}(h)
	wait:
		for {
			select {
			case <-done:
				cancel()
				break wait
			case event := <-events:
				switch event.Cmd {
				case svc.Interrogate:
					changes <- running
				case svc.Stop, svc.Shutdown:
					changes <- svc.Status{State: svc.StopPending}
					cancel()
					<-done
					return false, 0
				case svc.SessionChange:
					switch event.EventType {
					case windows.WTS_SESSION_LOCK, windows.WTS_SESSION_LOGOFF, windows.WTS_CONSOLE_DISCONNECT, windows.WTS_REMOTE_DISCONNECT:
						cancel()
					}
				case svc.PowerEvent:
					const pbtAPMSuspend = 4
					if event.EventType == pbtAPMSuspend {
						cancel()
					}
				}
			}
		}
		// There is never more than one hardware owner. A closing client
		// may briefly retain the previous first-instance handle.
		for i := 0; i < 20; i++ {
			h, err = listen()
			if err == nil {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		if err != nil {
			return false, 3
		}
	}
}
