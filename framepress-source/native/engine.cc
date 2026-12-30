// NeonCompress Engine. Private Node-API binding for our own media workers.
// Only the Electron main process loads it. Renderer requests never carry PIDs.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <tlhelp32.h>
#include <psapi.h>
#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <map>
#include <memory>
#include <vector>

// The subset of the stable Node-API ABI used here is the same in Node and
// Electron. Resolve exports on the host instead of linking a specific node.lib.
using Env = struct napi_env__*;
using Value = struct napi_value__*;
using Info = struct napi_callback_info__*;
using Handler = Value (__cdecl *)(Env, Info);
static int (__cdecl *createFunction)(Env, const char*, size_t, Handler, void*, Value*);
static int (__cdecl *arguments)(Env, Info, size_t*, Value*, Value*, void**);
static int (__cdecl *integer)(Env, Value, int32_t*);
static int (__cdecl *number)(Env, double, Value*);
static int (__cdecl *raiseError)(Env, const char*, const char*);
static int (__cdecl *getString)(Env, Value, char16_t*, size_t, size_t*);
static int (__cdecl *setProperty)(Env, Value, const char*, Value);
using Task = struct napi_async_work__*;
using Deferred = struct napi_deferred__*;
static int (__cdecl *createName)(Env,const char*,size_t,Value*);
static int (__cdecl *createPromise)(Env,Deferred*,Value*);
static int (__cdecl *resolvePromise)(Env,Deferred,Value);
static int (__cdecl *createTask)(Env,Value,Value,void(__cdecl *)(Env,void*),void(__cdecl *)(Env,int,void*),void*,Task*);
static int (__cdecl *queueTask)(Env,Task);
static int (__cdecl *deleteTask)(Env,Task);

struct Handle {
  HANDLE h = nullptr;
  Handle(HANDLE value = nullptr) : h(value) {}
  Handle(const Handle&) = delete;
  Handle(Handle&& other) noexcept : h(other.h) { other.h = nullptr; }
  explicit operator bool() const { return h && h != INVALID_HANDLE_VALUE; }
  ~Handle() { if (*this) CloseHandle(h); }
};

static bool ownedMedia(DWORD pid) {
  Handle list(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0));
  PROCESSENTRY32W p{};
  p.dwSize = sizeof(p);
  if (!list || !Process32FirstW(list.h, &p)) return false;
  do {
    if (p.th32ProcessID == pid)
      return p.th32ParentProcessID == GetCurrentProcessId() &&
        (!_wcsicmp(p.szExeFile,L"NeonCompress.exe") || !_wcsicmp(p.szExeFile,L"ffmpeg.exe") ||
         !_wcsicmp(p.szExeFile,L"ffprobe.exe"));
  } while (Process32NextW(list.h, &p));
  return false;
}

struct Worker {
  DWORD pid;
  Handle process, job;
  std::map<DWORD,Handle> held;
  bool grouped = false;
  int share = 100;
  explicit Worker(DWORD id) : pid(id),
    process(OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ | PROCESS_SET_QUOTA |
                        PROCESS_TERMINATE | SYNCHRONIZE, FALSE, id)),
    job(CreateJobObjectW(nullptr, nullptr)) {}
  bool alive() const { return process && WaitForSingleObject(process.h,0) == WAIT_TIMEOUT; }
  bool attach() {
    if (!alive() || !ownedMedia(pid) || !alive()) return false;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    grouped = job && SetInformationJobObject(job.h, JobObjectExtendedLimitInformation, &limits, sizeof(limits))
                  && AssignProcessToJobObject(job.h, process.h);
    return grouped;
  }
  bool limit(int percent) {
    if (percent == share || !alive()) return true;
    if (!grouped || percent < 1 || percent > 100) return false;
    JOBOBJECT_CPU_RATE_CONTROL_INFORMATION rate{};
    rate.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
    rate.CpuRate = percent * 100;
    if (!SetInformationJobObject(job.h, JobObjectCpuRateControlInformation, &rate, sizeof(rate))) return false;
    share = percent;
    return true;
  }
  bool resume() {
    bool ok = true;
    for (auto& pair : held) {
      HANDLE h = pair.second.h;
      if (ResumeThread(h) == DWORD(-1) && alive() && WaitForSingleObject(h,0) == WAIT_TIMEOUT) ok = false;
    }
    held.clear();
    // Never leave an unresumable writer behind.
    if (!ok) TerminateJobObject(job.h, ERROR_CANCELLED);
    return ok;
  }
  bool freeze() {
    // A worker can start more threads while the first snapshot is in use.
    // Keep handles to exactly our own increments. Roll back on any failure.
    for (int attempt = 0; attempt < 12 && alive(); ++attempt) {
      Handle list(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0));
      THREADENTRY32 e{};
      e.dwSize = sizeof(e);
      if (!list || !Thread32First(list.h, &e)) break;
      bool retry = false;
      do {
        if (e.th32OwnerProcessID != pid || held.count(e.th32ThreadID)) continue;
        Handle thread(OpenThread(THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION |
                                 SYNCHRONIZE, FALSE, e.th32ThreadID));
        retry = true;
        if (!thread || GetProcessIdOfThread(thread.h) != pid || !alive()) continue;
        auto& handle = held.emplace(e.th32ThreadID, std::move(thread)).first->second;
        if (SuspendThread(handle.h) == DWORD(-1)) held.erase(e.th32ThreadID);
      } while (Thread32Next(list.h,&e));
      if (!retry && !held.empty()) return true;
    }
    resume();
    return !alive();
  }
  double memory() {
    PROCESS_MEMORY_COUNTERS counters{};
    return GetProcessMemoryInfo(process.h, &counters, sizeof(counters)) ? double(counters.WorkingSetSize) : -1;
  }
  double seconds() {
    FILETIME start, end, kernel, user;
    if (!GetProcessTimes(process.h,&start,&end,&kernel,&user)) return -1;
    auto ticks = [](FILETIME t) { return t.dwHighDateTime * 4294967296.0 + t.dwLowDateTime; };
    return (ticks(kernel)+ticks(user)) / 1e7;
  }
  ~Worker() { if (!held.empty()) resume(); }
};
static std::map<int32_t, std::unique_ptr<Worker>> workers;
// Keep a verified output readable but deny writers, replacement and deletion
// while the caller re-hashes it and awaits the Windows recycle operation.
static std::map<int32_t, Handle> outputLocks;
static bool readPath(Env env,Value arg,std::vector<char16_t>& file) {
  size_t length = 0, written = 0;
  if (getString(env,arg,nullptr,0,&length) || length < 3 || length > 32766) return false;
  file.resize(length+1);
  return !getString(env,arg,file.data(),file.size(),&written) && written == length &&
    std::find(file.begin(),file.end()-1,0) == file.end()-1;
}

// A same-volume rename without REPLACE_EXISTING or COPY_ALLOWED. Run off
// the event loop so that a stalled network disk cannot freeze the window.
struct MoveTask {
  std::vector<char16_t> from,to;
  Handle lockedFile;
  std::vector<std::uint64_t> rename;
  DWORD renameSize = 0;
  Deferred promise{};
  Task work{};
  DWORD code = ERROR_GEN_FAILURE;
};
static void __cdecl executeMove(Env,void* data) {
  auto job = static_cast<MoveTask*>(data);
  FILETIME created{}, current{};
  const bool haveTime = job->lockedFile && GetFileTime(job->lockedFile.h, &created, nullptr, nullptr);
  const BOOL ok = job->lockedFile
    ? SetFileInformationByHandle(job->lockedFile.h, FileRenameInfo, job->rename.data(), job->renameSize)
    : MoveFileExW(reinterpret_cast<LPCWSTR>(job->from.data()), reinterpret_cast<LPCWSTR>(job->to.data()), MOVEFILE_WRITE_THROUGH);
  job->code = ok ? 0 : GetLastError();
  // NTFS can inherit the creation time of a recently displaced namesake.
  // Restore only the creation time through our still-locked handle. The
  // caller compares the full seal after close and retains the backup on mismatch.
  if (ok && haveTime && GetFileTime(job->lockedFile.h, &current, nullptr, nullptr) &&
      CompareFileTime(&created, &current) != 0) {
    SetFileTime(job->lockedFile.h, &created, nullptr, nullptr);
  }
}
static void __cdecl finishMove(Env env,int status,void* data) {
  std::unique_ptr<MoveTask> job(static_cast<MoveTask*>(data));
  Value result{};
  if (!number(env,status ? ERROR_OPERATION_ABORTED : job->code,&result))
    resolvePromise(env,job->promise,result);
  deleteTask(env,job->work);
}
static Value queueMove(Env env, std::unique_ptr<MoveTask> job) {
  Value promise{}, label{};
  if (!createName(env,"NeonCompressMove",16,&label) &&
      !createPromise(env,&job->promise,&promise) &&
      !createTask(env,nullptr,label,executeMove,finishMove,job.get(),&job->work)) {
    if (!queueTask(env,job->work)) {
      job.release();
      return promise;
    }
    deleteTask(env,job->work);
  }
  raiseError(env,nullptr,"Cannot queue output move");
  return nullptr;
}
static Value __cdecl moveNew(Env env, Info info) {
  try {
    auto job = std::make_unique<MoveTask>();
    Value argv[2]{};
    size_t argc = 2;
    if (!arguments(env,info,&argc,argv,nullptr,nullptr) && argc == 2 &&
        readPath(env,argv[0],job->from) && readPath(env,argv[1],job->to)) return queueMove(env,std::move(job));
  } catch (...) {
    raiseError(env,nullptr,"Move initialization failed");
    return nullptr;
  }
  raiseError(env,nullptr,"Cannot queue output move");
  return nullptr;
}

static Value __cdecl moveLocked(Env env, Info info) {
  try {
    auto job = std::make_unique<MoveTask>();
    Value argv[2]{}, failure{};
    size_t argc = 2;
    int32_t key = 0;
    if (arguments(env,info,&argc,argv,nullptr,nullptr) || argc != 2 || integer(env,argv[0],&key) ||
        !readPath(env,argv[1],job->to)) {
      raiseError(env,nullptr,"Invalid locked output move");
      return nullptr;
    }
    HANDLE duplicate = nullptr;
    const auto source = outputLocks.find(key);
    if (source == outputLocks.end()) {
      if (!number(env,ERROR_INVALID_HANDLE,&failure)) return failure;
      return nullptr;
    }
    if (!DuplicateHandle(GetCurrentProcess(),source->second.h,GetCurrentProcess(),&duplicate,0,FALSE,DUPLICATE_SAME_ACCESS)) {
      if (!number(env,GetLastError(),&failure)) return failure;
      return nullptr;
    }
    job->lockedFile.h = duplicate;
    const auto nameBytes = (job->to.size()-1)*sizeof(WCHAR);
    const auto capacity = offsetof(FILE_RENAME_INFO,FileName) + job->to.size()*sizeof(WCHAR);
    job->rename.resize((capacity+sizeof(std::uint64_t)-1)/sizeof(std::uint64_t));
    job->renameSize = static_cast<DWORD>(capacity);
    auto rename = reinterpret_cast<FILE_RENAME_INFO*>(job->rename.data());
    rename->ReplaceIfExists = FALSE;
    rename->RootDirectory = nullptr;
    rename->FileNameLength = static_cast<DWORD>(nameBytes);
    std::memcpy(rename->FileName,job->to.data(),nameBytes);
    return queueMove(env,std::move(job));
  } catch (...) {
    raiseError(env,nullptr,"Locked output move initialization failed");
    return nullptr;
  }
}

static Value lockFile(Env env, Info info, bool move) {
  Value arg{}, result{};
  size_t argc = 1;
  try {
    std::vector<char16_t> file;
    if (arguments(env,info,&argc,&arg,nullptr,nullptr) || argc != 1 || !readPath(env,arg,file)) {
      raiseError(env,nullptr,"Invalid output path");
      return nullptr;
    }
    const DWORD access = GENERIC_READ | (move ? (DELETE | FILE_WRITE_ATTRIBUTES) : 0);
    Handle guard(CreateFileW(reinterpret_cast<LPCWSTR>(file.data()),access,FILE_SHARE_READ,
      nullptr,OPEN_EXISTING,FILE_FLAG_OPEN_REPARSE_POINT,nullptr));
    BY_HANDLE_FILE_INFORMATION stat{};
    int32_t key = 0;
    if (guard && GetFileType(guard.h) == FILE_TYPE_DISK && GetFileInformationByHandle(guard.h,&stat) &&
        !(stat.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) {
      key = 1;
      while (outputLocks.count(key)) ++key;
      outputLocks.emplace(key,std::move(guard));
    }
    if (!number(env,key,&result)) return result;
    if (key) outputLocks.erase(key);
  } catch (...) { raiseError(env,nullptr,"Output lock failed"); }
  return nullptr;
}
static Value __cdecl lockRead(Env env, Info info) { return lockFile(env,info,false); }
static Value __cdecl lockMove(Env env, Info info) { return lockFile(env,info,true); }
static double dispatch(int op, int id, int value) {
  if (op == 7) return outputLocks.erase(id) == 1 ? 1 : 0;
  auto it = workers.find(id);
  if (op == 0) {
    if (id <= 0 || it != workers.end()) return 0;
    auto worker = std::make_unique<Worker>(id);
    if (!worker->attach()) return 0;
    workers.emplace(id, std::move(worker));
    return 1;
  }
  if (it == workers.end()) return -1;
  Worker& worker = *it->second;
  switch(op) {
    case 1: return worker.freeze();
    case 2: return worker.resume();
    case 3: return worker.memory();
    case 4: return worker.seconds();
    case 5: return worker.limit(value);
    case 6: workers.erase(it); return 1;
    default: return -1;
  }
}
static Value __cdecl call(Env env, Info info) {
  size_t argc = 3;
  Value argv[3], output{};
  int32_t op = 0, id = 0, value = 0;
  if (arguments(env,info,&argc,argv,nullptr,nullptr) || argc != 3 ||
      integer(env,argv[0],&op) || integer(env,argv[1],&id) || integer(env,argv[2],&value)) {
    raiseError(env,nullptr,"Invalid worker arguments");
    return nullptr;
  }
  try {
    if (!number(env,dispatch(op,id,value),&output)) return output;
  } catch (...) { raiseError(env,nullptr,"Worker operation failed"); }
  return nullptr;
}
extern "C" __declspec(dllexport) Value __cdecl napi_register_module_v1(Env env, Value) {
  HMODULE host = GetModuleHandleW(nullptr);
#define BIND(target,name) target=reinterpret_cast<decltype(target)>(GetProcAddress(host,name)); if(!target) return nullptr
  BIND(createFunction,"napi_create_function");
  BIND(arguments,"napi_get_cb_info");
  BIND(integer,"napi_get_value_int32");
  BIND(number,"napi_create_double");
  BIND(raiseError,"napi_throw_error");
  BIND(getString,"napi_get_value_string_utf16");
  BIND(setProperty,"napi_set_named_property");
  BIND(createName,"napi_create_string_utf8");
  BIND(createPromise,"napi_create_promise");
  BIND(resolvePromise,"napi_resolve_deferred");
  BIND(createTask,"napi_create_async_work");
  BIND(queueTask,"napi_queue_async_work");
  BIND(deleteTask,"napi_delete_async_work");
#undef BIND
  Value result{}, guard{}, mover{}, moveGuard{}, lockedMover{};
  if (createFunction(env,"worker",6,call,nullptr,&result) ||
      createFunction(env,"lockRead",8,lockRead,nullptr,&guard) ||
      setProperty(env,result,"lockRead",guard) ||
      createFunction(env,"moveNew",7,moveNew,nullptr,&mover) ||
      setProperty(env,result,"moveNew",mover) ||
      createFunction(env,"lockMove",8,lockMove,nullptr,&moveGuard) ||
      setProperty(env,result,"lockMove",moveGuard) ||
      createFunction(env,"moveLocked",10,moveLocked,nullptr,&lockedMover) ||
      setProperty(env,result,"moveLocked",lockedMover)) return nullptr;
  return result;
}
