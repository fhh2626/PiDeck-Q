// Test-only Windows launcher. Real HWND/WebView/clipboard tests run on a private
// window station, never the user's interactive desktop. No production startup flag.
#ifdef _WIN32
#include <windows.h>
#include <sddl.h>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

namespace {
constexpr DWORD kTargetTimeoutMs = 180'000;
constexpr DWORD kCleanupTimeoutMs = 5'000;
constexpr DWORD kQueueTimeoutMs = kTargetTimeoutMs + kCleanupTimeoutMs + 5'000;

/** Preserve Windows CRT argv quoting; never construct a shell command. */
std::wstring quote(const std::wstring &argument)
{
    std::wstring result = L"\"";
    size_t slashes = 0;
    for (wchar_t value : argument) {
        if (value == L'\\') { ++slashes; continue; }
        result.append(slashes * (value == L'\"' ? 2 : 1), L'\\');
        slashes = 0;
        if (value == L'\"') result += L'\\';
        result += value;
    }
    result.append(slashes * 2, L'\\');
    return result + L'\"';
}

std::wstring objectName(HANDLE handle)
{
    wchar_t buffer[512]{};
    DWORD needed = 0;
    if (!GetUserObjectInformationW(handle, UOI_NAME, buffer, sizeof(buffer), &needed)) return {};
    return buffer;
}

int fail(const char *operation)
{
    std::fprintf(stderr, "isolated-desktop: %s failed (%lu)\n", operation, GetLastError());
    return 125;
}

/** Own the caller and reduced tokens only while creating the test process. */
struct Token {
    HANDLE value = nullptr;
    ~Token() { if (value) CloseHandle(value); }
};

/** Verify the actual process, not the intended launch flags. */
bool isStandardUser(HANDLE process)
{
    Token token;
    if (!OpenProcessToken(process, TOKEN_QUERY | TOKEN_DUPLICATE, &token.value)) return false;
    alignas(TOKEN_MANDATORY_LABEL) BYTE buffer[sizeof(TOKEN_MANDATORY_LABEL) + SECURITY_MAX_SID_SIZE];
    DWORD size = 0;
    if (!GetTokenInformation(token.value, TokenIntegrityLevel, buffer, sizeof(buffer), &size)) return false;
    const PSID label = reinterpret_cast<TOKEN_MANDATORY_LABEL *>(buffer)->Label.Sid;
    Token membership;
    BYTE administrators[SECURITY_MAX_SID_SIZE];
    size = sizeof(administrators);
    BOOL admin = TRUE;
    if (!CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, administrators, &size)
        || !DuplicateToken(token.value, SecurityIdentification, &membership.value)
        || !CheckTokenMembership(membership.value, administrators, &admin)) return false;
    if (admin || !IsWellKnownSid(label, WinMediumLabelSid)) {
        SetLastError(ERROR_ACCESS_DENIED);
        return false;
    }
    return true;
}

/** Hosted Windows runners are elevated. WebView2 ignores browser argument overrides
 * at high integrity. Keep the same profile and logon, but remove admin rights and
 * privileges for the isolated test only. No linked UAC token or Explorer required. */
bool makeStandardToken(Token &child, PSECURITY_DESCRIPTOR descriptor, const char *&operation)
{
    Token caller;
    operation = "open launcher token";
    // CreateRestrictedToken preserves the handle rights of the source token.
    const DWORD access = TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ADJUST_DEFAULT | TOKEN_ASSIGN_PRIMARY;
    if (!OpenProcessToken(GetCurrentProcess(), access, &caller.value)) return false;
    operation = "restrict test token";
    BYTE administrators[SECURITY_MAX_SID_SIZE];
    DWORD size = sizeof(administrators);
    if (!CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, administrators, &size)) return false;
    SID_AND_ATTRIBUTES deny{administrators, 0};
    if (!CreateRestrictedToken(caller.value, DISABLE_MAX_PRIVILEGE, 1, &deny, 0, nullptr,
                               0, nullptr, &child.value)) return false;
    // A non-split administrator token can default to Administrators as owner
    // and grant only that group and SYSTEM access to new kernel objects. The
    // reduced child must be able to open its own objects during DLL startup.
    operation = "set standard user object owner";
    alignas(TOKEN_USER) BYTE user[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
    if (!GetTokenInformation(caller.value, TokenUser, user, sizeof(user), &size)) return false;
    TOKEN_OWNER owner{reinterpret_cast<TOKEN_USER *>(user)->User.Sid};
    if (!SetTokenInformation(child.value, TokenOwner, &owner, sizeof(owner))) return false;
    operation = "set standard user default ACL";
    TOKEN_DEFAULT_DACL acl{};
    BOOL present = FALSE, defaulted = FALSE;
    if (!GetSecurityDescriptorDacl(descriptor, &present, &acl.DefaultDacl, &defaulted)
        || !present || !acl.DefaultDacl
        || !SetTokenInformation(child.value, TokenDefaultDacl, &acl, sizeof(acl))) return false;
    operation = "set test token integrity";
    BYTE medium[SECURITY_MAX_SID_SIZE];
    size = sizeof(medium);
    if (!CreateWellKnownSid(WinMediumLabelSid, nullptr, medium, &size)) return false;
    TOKEN_MANDATORY_LABEL label{{medium, SE_GROUP_INTEGRITY}};
    return SetTokenInformation(child.value, TokenIntegrityLevel, &label, sizeof(label) + size);
}

/** Do not rely on an elevated creator's default ACL: the child cannot use an
 * Administrators grant. Scope both objects to this account and SYSTEM, and
 * label them at the child's integrity level. Never edit an existing station. */
struct PrivateUiAccess {
    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), nullptr, FALSE};
    ~PrivateUiAccess() { if (attributes.lpSecurityDescriptor) LocalFree(attributes.lpSecurityDescriptor); }

    bool initialize()
    {
        Token token;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token.value)) return false;
        alignas(TOKEN_USER) BYTE buffer[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE];
        DWORD size = 0;
        if (!GetTokenInformation(token.value, TokenUser, buffer, sizeof(buffer), &size)) return false;
        LPWSTR user = nullptr;
        if (!ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER *>(buffer)->User.Sid, &user)) return false;
        const std::wstring descriptor = std::wstring(L"D:P(A;;GA;;;SY)(A;;GA;;;") + user
            + L")S:(ML;;NW;;;ME)";
        LocalFree(user);
        return ConvertStringSecurityDescriptorToSecurityDescriptorW(descriptor.c_str(), SDDL_REVISION_1,
                                                                   &attributes.lpSecurityDescriptor, nullptr);
    }
};

/** Child probe proves that real windows and clipboard work outside WinSta0. */
int probe(bool standardUser)
{
    if (standardUser) {
        if (!isStandardUser(GetCurrentProcess())) return fail("probe token");
        std::puts("medium integrity and non-admin verified");
    }
    USEROBJECTFLAGS flags{};
    DWORD needed = 0;
    if (!GetUserObjectInformationW(GetProcessWindowStation(), UOI_FLAGS, &flags, sizeof(flags), &needed)
        || (flags.dwFlags & WSF_VISIBLE)
        || objectName(GetThreadDesktop(GetCurrentThreadId())).find(L"PiDeck-") != 0)
        return fail("isolation verification");
    if (standardUser) {
        // Reopen by name as a descendant would, without inherited UI handles.
        HWINSTA station = OpenWindowStationW(objectName(GetProcessWindowStation()).c_str(), FALSE,
                                              WINSTA_ACCESSCLIPBOARD | WINSTA_READATTRIBUTES);
        if (!station) return fail("probe station access");
        CloseWindowStation(station);
        HDESK desktop = OpenDesktopW(objectName(GetThreadDesktop(GetCurrentThreadId())).c_str(),
                                     0, FALSE, DESKTOP_CREATEWINDOW | DESKTOP_READOBJECTS | DESKTOP_WRITEOBJECTS);
        if (!desktop) return fail("probe desktop access");
        CloseDesktop(desktop);
        std::puts("private station and desktop access verified");
    }
    HWND window = CreateWindowExW(0, L"STATIC", L"Isolated test probe", WS_OVERLAPPEDWINDOW,
                                  0, 0, 320, 240, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    if (!window) return fail("probe HWND");
    ShowWindow(window, SW_SHOW);
    RECT bounds{};
    if (!GetWindowRect(window, &bounds) || bounds.right <= bounds.left) return fail("probe geometry");
    if (!OpenClipboard(window)) return fail("private clipboard");
    EmptyClipboard();
    const wchar_t text[] = L"PiDeck private clipboard probe";
    HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, sizeof(text));
    if (!memory) return fail("clipboard allocation");
    void *data = GlobalLock(memory);
    if (!data) return fail("clipboard lock");
    CopyMemory(data, text, sizeof(text));
    GlobalUnlock(memory);
    if (!SetClipboardData(CF_UNICODETEXT, memory)) return fail("clipboard write");
    CloseClipboard();
    DestroyWindow(window);
    std::puts("private HWND and clipboard verified");
    return 0;
}

/** Handles remain alive until all job descendants are terminated, including WebView2. */
struct Isolation {
    HWINSTA station = nullptr;
    HDESK desktop = nullptr;
    HANDLE job = nullptr;
    HANDLE mutex = nullptr;
    bool ownsMutex = false;
    ~Isolation()
    {
        if (job) { TerminateJobObject(job, 0); CloseHandle(job); }
        if (desktop) CloseDesktop(desktop);
        if (station) CloseWindowStation(station);
        if (ownsMutex) ReleaseMutex(mutex);
        if (mutex) CloseHandle(mutex);
    }
};

} // namespace

int wmain(int argc, wchar_t **argv)
{
    // Children inherit this mode: loader/crash failures must report an exit code,
    // not block unattended runs on a Windows system-error dialog.
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    if (argc == 2 && std::wstring(argv[1]) == L"--probe") return probe(false);
    if (argc == 2 && std::wstring(argv[1]) == L"--probe-standard") return probe(true);
    if (argc == 2 && std::wstring(argv[1]) == L"--policy") {
        std::printf("{\"targetMs\":%lu,\"cleanupMs\":%lu,\"queueMs\":%lu}\n", kTargetTimeoutMs, kCleanupTimeoutMs, kQueueTimeoutMs);
        return 0;
    }
    const bool standardUser = argc > 1 && std::wstring(argv[1]) == L"--standard-user";
    const int target = standardUser ? 2 : 1;
    const bool selfTest = argc == target + 1 && std::wstring(argv[target]) == L"--self-test";
    if (argc <= target) {
        std::fputs("usage: PiDeck-IsolatedDesktop [--standard-user] <executable> [arguments...]\n", stderr);
        return 125;
    }
    const HWINSTA originalStation = GetProcessWindowStation();
    const std::wstring originalName = objectName(originalStation);
    const std::wstring desktopLeaf = L"PiDeck-" + std::to_wstring(GetCurrentProcessId())
        + L"-" + std::to_wstring(GetTickCount64());
    PrivateUiAccess access;
    if (standardUser && !access.initialize()) return fail("private UI security descriptor");
    SECURITY_ATTRIBUTES *attributes = standardUser ? &access.attributes : nullptr;
    // Only administrators may explicitly name a station. Use a fresh one on
    // elevated runners rather than reusing the elevated per-logon station.
    const bool dedicated = standardUser && !isStandardUser(GetCurrentProcess());
    std::wstring stationName;
    Isolation isolation;
    isolation.station = CreateWindowStationW(dedicated ? desktopLeaf.c_str() : nullptr,
                                             dedicated ? CWF_CREATE_ONLY : 0, WINSTA_ALL_ACCESS, attributes);
    if (isolation.station) stationName = objectName(isolation.station);
    if (!isolation.station) {
        const DWORD error = GetLastError();
        JOBOBJECT_BASIC_UI_RESTRICTIONS restrictions{};
        QueryInformationJobObject(nullptr, JobObjectBasicUIRestrictions, &restrictions, sizeof(restrictions), nullptr);
        std::fprintf(stderr, "isolation diagnostic: job UI restrictions=%lu\n", restrictions.UIRestrictionsClass);
        SetLastError(error);
        return fail("CreateWindowStation");
    }
    USEROBJECTFLAGS stationFlags{};
    DWORD needed = 0;
    if (!GetUserObjectInformationW(isolation.station, UOI_FLAGS, &stationFlags, sizeof(stationFlags), &needed)
        || (stationFlags.dwFlags & WSF_VISIBLE)) return fail("noninteractive station verification");
    // Windows may reuse its per-logon noninteractive station. Serialize test jobs
    // there so concurrent native suites cannot mutate each other's private clipboard.
    const std::wstring mutexName = L"Local\\PiDeck-Isolated-" + stationName;
    isolation.mutex = CreateMutexW(nullptr, FALSE, mutexName.c_str());
    if (!isolation.mutex) return fail("isolation mutex");
    const DWORD lock = WaitForSingleObject(isolation.mutex, kQueueTimeoutMs);
    if (lock != WAIT_OBJECT_0 && lock != WAIT_ABANDONED) return fail("isolation mutex deadline");
    isolation.ownsMutex = true;
    if (!SetProcessWindowStation(isolation.station)) return fail("SetProcessWindowStation");
    isolation.desktop = CreateDesktopW(desktopLeaf.c_str(), nullptr, nullptr, 0, GENERIC_ALL, attributes);
    const DWORD creationError = GetLastError();
    if (!SetProcessWindowStation(originalStation)) return fail("restore window station");
    if (!isolation.desktop) { SetLastError(creationError); return fail("CreateDesktop"); }
    if (objectName(GetProcessWindowStation()) != originalName) return fail("parent station changed");

    isolation.job = CreateJobObjectW(nullptr, nullptr);
    if (!isolation.job) return fail("CreateJobObject");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limit{};
    limit.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(isolation.job, JobObjectExtendedLimitInformation, &limit, sizeof(limit)))
        return fail("job limit");

    wchar_t ownPath[32768]{};
    if (selfTest && !GetModuleFileNameW(nullptr, ownPath, DWORD(std::size(ownPath)))) return fail("launcher path");
    const std::wstring program = selfTest ? ownPath : argv[target];
    std::wstring command = quote(program);
    if (selfTest) command += standardUser ? L" --probe-standard" : L" --probe";
    else for (int index = target + 1; index < argc; ++index) command += L" " + quote(argv[index]);
    std::vector<wchar_t> writable(command.begin(), command.end());
    writable.push_back(L'\0');
    std::wstring desktopName = stationName + L"\\" + desktopLeaf;
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    startup.lpDesktop = desktopName.data();
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
    startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
    startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    for (HANDLE handle : {startup.hStdInput, startup.hStdOutput, startup.hStdError}) {
        if (handle && handle != INVALID_HANDLE_VALUE) SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
    }
    PROCESS_INFORMATION child{};
    // Suspend until job ownership is installed so no renderer/sidecar can escape cleanup.
    const DWORD flags = CREATE_SUSPENDED | CREATE_NO_WINDOW;
    if (standardUser) {
        Token token;
        const char *operation = nullptr;
        if (!makeStandardToken(token, attributes->lpSecurityDescriptor, operation)) return fail(operation);
        if (!CreateProcessAsUserW(token.value, program.c_str(), writable.data(), attributes, attributes,
                                  TRUE, flags, nullptr, nullptr, &startup, &child))
            return fail("CreateProcessAsUser");
    } else if (!CreateProcessW(program.c_str(), writable.data(), nullptr, nullptr, TRUE,
                               flags, nullptr, nullptr, &startup, &child)) {
        return fail("CreateProcess");
    }
    // Establish kill-on-close ownership before inspecting the suspended target.
    const bool assigned = AssignProcessToJobObject(isolation.job, child.hProcess);
    if (!assigned || (standardUser && !isStandardUser(child.hProcess))) {
        const DWORD error = GetLastError();
        TerminateProcess(child.hProcess, 125);
        CloseHandle(child.hThread); CloseHandle(child.hProcess);
        SetLastError(error);
        return fail(assigned ? "verify standard user token" : "AssignProcessToJobObject");
    }
    std::fprintf(stderr, "isolated-desktop: noninteractive station established\n");
    ResumeThread(child.hThread);
    CloseHandle(child.hThread);
    const DWORD waited = WaitForSingleObject(child.hProcess, selfTest ? 10'000 : kTargetTimeoutMs);
    DWORD exitCode = 125;
    if (waited == WAIT_OBJECT_0) GetExitCodeProcess(child.hProcess, &exitCode);
    else std::fputs("isolated-desktop: target exceeded its unattended execution deadline\n", stderr);
    if (selfTest && exitCode != 0)
        std::fprintf(stderr, "isolated-desktop: self-test exit=0x%08lX\n", exitCode);
    CloseHandle(child.hProcess);
    // Stop orphaned descendants before the station/desktop are released. This has no
    // effect on the target's exit status and never touches another application tree.
    TerminateJobObject(isolation.job, 0);
    const ULONGLONG cleanupDeadline = GetTickCount64() + kCleanupTimeoutMs;
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
    while (QueryInformationJobObject(isolation.job, JobObjectBasicAccountingInformation,
                                     &accounting, sizeof(accounting), nullptr)
           && accounting.ActiveProcesses != 0 && GetTickCount64() < cleanupDeadline) {
        // Termination is asynchronous. Wait for actual process exit so Chromium
        // profile handles are released before Node removes the fixture directory.
        Sleep(10);
    }
    if (accounting.ActiveProcesses != 0) {
        std::fputs("isolated-desktop: descendants did not finish cleanup\n", stderr);
        return 125;
    }
    return int(exitCode);
}
#else
int main() { return 125; }
#endif
