#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <shellapi.h>
#include <stdio.h>
#include <string.h>

static DWORD secure_path(const wchar_t *path, BOOL directory, PSID user, PSID system, PSID administrators) {
    DWORD status = ERROR_ACCESS_DENIED;
    BY_HANDLE_FILE_INFORMATION facts;
    PSECURITY_DESCRIPTOR descriptor = NULL;
    PSID owner = NULL;
    PACL current = NULL;
    PACL desired = NULL;
    SECURITY_DESCRIPTOR_CONTROL control;
    DWORD revision;
    EXPLICIT_ACCESSW entries[3] = {0};
    PSID allowed[] = {user, system, administrators};
    unsigned int i;
    HANDLE handle = CreateFileW(path, READ_CONTROL | WRITE_DAC,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    if (handle == INVALID_HANDLE_VALUE) return GetLastError();
    if (GetFileType(handle) != FILE_TYPE_DISK || !GetFileInformationByHandle(handle, &facts) ||
        (facts.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
        ((facts.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != directory) goto done;

    status = GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        &owner, NULL, &current, NULL, &descriptor);
    if (status != ERROR_SUCCESS) goto done;
    if (!owner || !EqualSid(owner, user)) {
        status = ERROR_INVALID_OWNER;
        goto done;
    }
    for (i = 0; i < 3; i++) {
        entries[i].grfAccessPermissions = FILE_ALL_ACCESS;
        entries[i].grfAccessMode = SET_ACCESS;
        entries[i].grfInheritance = directory ? SUB_CONTAINERS_AND_OBJECTS_INHERIT : NO_INHERITANCE;
        BuildTrusteeWithSidW(&entries[i].Trustee, allowed[i]);
    }
    status = SetEntriesInAclW(3, entries, NULL, &desired);
    if (status != ERROR_SUCCESS) goto done;
    // Compare the ACEs in their stored order. A different order is safe to normalize.
    if (current && IsValidAcl(current) && GetSecurityDescriptorControl(descriptor, &control, &revision) &&
        (control & SE_DACL_PROTECTED) && current->AceCount == desired->AceCount) {
        for (i = 0; i < desired->AceCount; i++) {
            ACE_HEADER *existing = NULL;
            ACE_HEADER *expected = NULL;
            if (!GetAce(current, i, (void **)&existing) || !GetAce(desired, i, (void **)&expected) ||
                existing->AceSize != expected->AceSize || memcmp(existing, expected, expected->AceSize)) break;
        }
        if (i == desired->AceCount) goto done;
    }
    status = SetSecurityInfo(handle, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
        NULL, NULL, desired, NULL);
 done:
    if (desired) LocalFree(desired);
    if (descriptor) LocalFree(descriptor);
    CloseHandle(handle);
    return status;
}

int main(void) {
    DWORD status = ERROR_INVALID_PARAMETER;
    HANDLE token = NULL;
    HANDLE heap = GetProcessHeap();
    TOKEN_USER *token_user = NULL;
    BYTE system[SECURITY_MAX_SID_SIZE], administrators[SECURITY_MAX_SID_SIZE];
    DWORD system_size = sizeof(system), administrators_size = sizeof(administrators), token_size = 0;
    int argc, i;
    LPWSTR *argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv || argc < 2) goto done;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
        status = GetLastError();
        goto done;
    }
    GetTokenInformation(token, TokenUser, NULL, 0, &token_size);
    if (!token_size || GetLastError() != ERROR_INSUFFICIENT_BUFFER) {
        status = GetLastError();
        goto done;
    }
    token_user = HeapAlloc(heap, 0, token_size);
    if (!token_user) {
        status = ERROR_OUTOFMEMORY;
        goto done;
    }
    if (!GetTokenInformation(token, TokenUser, token_user, token_size, &token_size) ||
        !CreateWellKnownSid(WinLocalSystemSid, NULL, system, &system_size) ||
        !CreateWellKnownSid(WinBuiltinAdministratorsSid, NULL, administrators, &administrators_size)) {
        status = GetLastError();
        goto done;
    }
    for (i = 1; i < argc; i++) {
        status = secure_path(argv[i], i == 1, token_user->User.Sid, system, administrators);
        if (status != ERROR_SUCCESS) break;
    }
 done:
    if (status != ERROR_SUCCESS) fprintf(stderr, "Private storage ACL operation failed (%lu)\n", (unsigned long)status);
    if (token_user) HeapFree(heap, 0, token_user);
    if (token) CloseHandle(token);
    if (argv) LocalFree(argv);
    return status == ERROR_SUCCESS ? 0 : 1;
}
