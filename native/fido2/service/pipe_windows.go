package main

import (
	"context"
	"errors"
	"os"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

var pipeName = windows.StringToUTF16Ptr(`\\.\pipe\TermDesk.YubiKey.v1`)

// Only the interactive client may read/write data. FILE_CREATE_PIPE_INSTANCE
// shares its bit with FILE_APPEND_DATA, so do not grant GENERIC_WRITE.
const clientRights = windows.FILE_READ_DATA | windows.FILE_WRITE_DATA | windows.FILE_READ_ATTRIBUTES | windows.SYNCHRONIZE

func listen() (windows.Handle, error) {
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;GA;;;SY)(A;;0x00100083;;;IU)")
	if err != nil {
		return 0, err
	}
	sa := windows.SecurityAttributes{SecurityDescriptor: sd}
	sa.Length = uint32(unsafe.Sizeof(sa))
	return windows.CreateNamedPipe(pipeName, windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_FIRST_PIPE_INSTANCE|windows.FILE_FLAG_OVERLAPPED,
		windows.PIPE_REJECT_REMOTE_CLIENTS, 1, 65536, 65536, 0, &sa)
}

func accept(ctx context.Context, h windows.Handle) error {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(event)
	ov := &windows.Overlapped{HEvent: event}
	err = windows.ConnectNamedPipe(h, ov)
	if err == windows.ERROR_PIPE_CONNECTED {
		return nil
	}
	if err != windows.ERROR_IO_PENDING {
		return err
	}
	done := make(chan struct{})
	cancel := context.AfterFunc(ctx, func() { windows.CancelIoEx(h, ov); close(done) })
	var n uint32
	err = windows.GetOverlappedResult(h, ov, &n, true)
	if !cancel() {
		<-done
	}
	return err
}

// Authenticate both the installed relay and its TermDesk parent in the
// currently attached console session. No PID or path comes from a packet.
func trustedProcess(pid, session uint32, sid *windows.SID, path string) (uint32, bool) {
	var actual uint32
	if windows.ProcessIdToSessionId(pid, &actual) != nil || actual != session {
		return 0, false
	}
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION|windows.SYNCHRONIZE, false, pid)
	if err != nil {
		return 0, false
	}
	defer windows.CloseHandle(h)
	name := make([]uint16, 32768)
	n := uint32(len(name))
	if windows.QueryFullProcessImageName(h, 0, &name[0], &n) != nil || !strings.EqualFold(windows.UTF16ToString(name[:n]), path) {
		return 0, false
	}
	var tok windows.Token
	if windows.OpenProcessToken(h, windows.TOKEN_QUERY, &tok) != nil {
		return 0, false
	}
	defer tok.Close()
	user, err := tok.GetTokenUser()
	if err != nil || !sid.Equals(user.User.Sid) {
		return 0, false
	}
	var info windows.PROCESS_BASIC_INFORMATION
	if windows.NtQueryInformationProcess(h, windows.ProcessBasicInformation, unsafe.Pointer(&info), uint32(unsafe.Sizeof(info)), nil) != nil {
		return 0, false
	}
	state, err := windows.WaitForSingleObject(h, 0)
	return uint32(info.InheritedFromUniqueProcessId), err == nil && state == uint32(windows.WAIT_TIMEOUT)
}

func (paths installation) trustedClient(h windows.Handle) bool {
	var pid uint32
	session := windows.WTSGetActiveConsoleSessionId()
	if session == 0 || session == 0xffffffff || !unlocked(session) || windows.GetNamedPipeClientProcessId(h, &pid) != nil {
		return false
	}
	var tok windows.Token
	if windows.WTSQueryUserToken(session, &tok) != nil {
		return false
	}
	defer tok.Close()
	user, err := tok.GetTokenUser()
	if err != nil {
		return false
	}
	parent, ok := trustedProcess(pid, session, user.User.Sid, paths.service)
	if !ok {
		return false
	}
	_, ok = trustedProcess(parent, session, user.User.Sid, paths.desktop)
	return ok
}

// Check the live SCM process ID before transferring ANY data, including a PIN.
// The relay needs query-status only, never permission to start/change a service.
func trustedServer(h windows.Handle) bool {
	var pid uint32
	if windows.GetNamedPipeServerProcessId(h, &pid) != nil || pid == 0 {
		return false
	}
	scm, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
	if err != nil {
		return false
	}
	defer windows.CloseServiceHandle(scm)
	sh, err := windows.OpenService(scm, windows.StringToUTF16Ptr(serviceName), windows.SERVICE_QUERY_STATUS)
	if err != nil {
		return false
	}
	s := mgr.Service{Handle: sh}
	defer s.Close()
	status, err := s.Query()
	return err == nil && status.State == svc.Running && status.ProcessId == pid
}

func client() error {
	until := time.Now().Add(3 * time.Second)
	for {
		h, err := windows.CreateFile(pipeName, clientRights, 0, nil, windows.OPEN_EXISTING,
			windows.FILE_FLAG_OVERLAPPED|windows.SECURITY_SQOS_PRESENT|windows.SECURITY_ANONYMOUS, 0)
		if err == nil {
			p := os.NewFile(uintptr(h), "fido-client")
			defer p.Close()
			if !trustedServer(h) {
				return invalid
			}
			return relay(p, os.Stdin, os.Stdout, os.Stderr)
		}
		if time.Now().After(until) || (!errors.Is(err, windows.ERROR_PIPE_BUSY) && !errors.Is(err, windows.ERROR_FILE_NOT_FOUND)) {
			return err
		}
		time.Sleep(60 * time.Millisecond)
	}
}
