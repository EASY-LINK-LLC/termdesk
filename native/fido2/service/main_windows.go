package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"
)

// Resolve the protected installation once. Neither a caller nor a pipe
// request can supply a different application or worker directory.
type installation struct {
	desktop   string
	service   string
	workerDir string
}

func installedPaths() (installation, error) {
	base, err := windows.KnownFolderPath(windows.FOLDERID_ProgramFiles, 0)
	if err != nil {
		return installation{}, err
	}
	root := filepath.Join(base, installDirectory)
	resources := filepath.Join(root, "resources")
	dir := filepath.Join(resources, "fido2")
	paths := installation{
		desktop:   filepath.Join(root, desktopFile),
		service:   filepath.Join(dir, "termdesk-yubikey.exe"),
		workerDir: dir,
	}
	path, err := os.Executable()
	if err != nil || !strings.EqualFold(path, paths.service) {
		return installation{}, invalid
	}
	// Reject junctions in the protected installation tree.
	for _, name := range []string{root, resources, dir, paths.service} {
		attrs, err := windows.GetFileAttributes(windows.StringToUTF16Ptr(name))
		if err != nil || attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
			return installation{}, invalid
		}
	}
	return paths, nil
}

func waitState(s *mgr.Service, want svc.State) error {
	until := time.Now().Add(20 * time.Second)
	for time.Now().Before(until) {
		st, err := s.Query()
		if err != nil {
			return err
		}
		if st.State == want {
			return nil
		}
		if want == svc.Running && st.State == svc.Stopped {
			return invalid
		}
		time.Sleep(150 * time.Millisecond)
	}
	return invalid
}

// Only invoked by the elevated installer and uninstaller. Never take a
// binary path, service name, account, or service arguments from a client.
func (paths installation) configure(remove bool) error {
	m, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer m.Disconnect()
	s, err := m.OpenService(serviceName)
	if err == nil {
		defer s.Close()
		cfg, e := s.Config()
		if e != nil || !strings.EqualFold(cfg.BinaryPathName, syscall.EscapeArg(paths.service)+" --service") {
			return invalid
		}
		status, e := s.Query()
		if e != nil {
			return e
		}
		if !remove && status.State == svc.Running {
			return nil
		}
		if status.State != svc.Stopped {
			if status.State != svc.StopPending {
				if _, e = s.Control(svc.Stop); e != nil && !errors.Is(e, windows.ERROR_SERVICE_NOT_ACTIVE) {
					return e
				}
			}
			if e = waitState(s, svc.Stopped); e != nil {
				return e
			}
		}
		if remove {
			return s.Delete()
		}
	} else {
		if !errors.Is(err, windows.ERROR_SERVICE_DOES_NOT_EXIST) {
			return err
		}
		if remove {
			return nil
		}
		s, err = m.CreateService(serviceName, paths.service, mgr.Config{
			DisplayName: serviceDisplay, Description: "Handles local TermDesk FIDO2 requests for the active Windows user.",
			StartType: mgr.StartAutomatic, ErrorControl: mgr.ErrorNormal,
		}, "--service")
		if err != nil {
			return err
		}
		defer s.Close()
	}
	if err = s.Start(); err == nil {
		err = waitState(s, svc.Running)
	}
	if err != nil {
		s.Delete()
	}
	return err
}

func run() error {
	if len(os.Args) != 2 {
		return invalid
	}
	paths, err := installedPaths()
	if err != nil {
		return err
	}
	switch os.Args[1] {
	case "--fido-mode":
		return fidoMode()
	case "--rdp-login":
		return remoteLogin()
	case "--client":
		return runClient()
	case "--install":
		if !validRuntime(paths.workerDir) {
			return invalid
		}
		return paths.configure(false)
	case "--uninstall":
		return paths.configure(true)
	case "--service":
		return svc.Run(serviceName, broker{paths: paths})
	}
	return invalid
}

func main() {
	if run() != nil {
		os.Exit(1)
	}
}
