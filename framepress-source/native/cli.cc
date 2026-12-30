#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shlobj.h>
#include <string>
#include <iostream>
#include <array>
#include <fstream>
#include <filesystem>
#include <algorithm>
namespace fs = std::filesystem;
static std::string utf8(const std::wstring &s) {
  int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, s.c_str(), -1, nullptr, 0, nullptr, nullptr);
  if (!n) return {};
  std::string dest(n, 0);
  WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, s.c_str(), -1, dest.data(), n, nullptr, nullptr);
  dest.pop_back();
  return dest;
}
int wmain(int argc, wchar_t **argv) {
  SetConsoleOutputCP(CP_UTF8);
  std::string command = argc > 1 ? utf8(argv[1]) : "";
  bool input = command=="add" || command=="analyze" || command=="dry-run";
  if ((input && argc!=3) || (!input && (argc!=2 || (command!="status" && command!="pause" && command!="resume")))) {
    std::cerr << "NeonCompressCLI status | pause | resume | analyze <file> | dry-run <file> | add <file>\n";
    return command=="--help" ? 0 : 2;
  }
  std::string file;
  if (input) {
    std::error_code ec;
    auto absolute = fs::absolute(argv[2], ec);
    if (ec) return 2;
    file = utf8(absolute.lexically_normal().wstring());
    if (file.empty() || file.size()>32000 || file.find_first_of("\r\n")!=std::string::npos) return 2;
  }
  wchar_t dir[MAX_PATH]{};
  if (FAILED(SHGetFolderPathW(nullptr, CSIDL_APPDATA, nullptr, SHGFP_TYPE_CURRENT, dir))) return 3;
  for (auto folder : {L"NeonCompress",L"Framepress"}) {
    std::ifstream session(fs::path(dir)/folder/L"local-session.txt");
    std::string id, token;
    if (!(session>>id>>token) || id.size()!=36 || token.size()!=64 ||
        id.find_first_not_of("abcdef0123456789-")!=std::string::npos ||
        token.find_first_not_of("abcdef0123456789")!=std::string::npos) continue;
    auto pipe = "\\\\.\\pipe\\NeonCompress-"+id;
    HANDLE h=CreateFileA(pipe.c_str(),GENERIC_READ|GENERIC_WRITE,0,nullptr,OPEN_EXISTING,
      SECURITY_SQOS_PRESENT|SECURITY_IDENTIFICATION, nullptr);
    if (h==INVALID_HANDLE_VALUE) continue;
    auto request=token+"\n"+command+"\n"+file+"\n";
    DWORD bytes=0;
    std::string reply;
    if (WriteFile(h,request.c_str(),static_cast<DWORD>(request.size()),&bytes,nullptr) && bytes==request.size()) {
      std::array<char,4096> buf{};
      while (ReadFile(h,buf.data(),static_cast<DWORD>(buf.size()),&bytes,nullptr) && bytes && reply.size()<8*1024*1024) {
        reply.append(buf.data(),bytes);
        if (reply.back()=='\n') break;
      }
    }
    CloseHandle(h);
    if (reply.empty() || reply.back()!='\n') return 4;
    std::cout << reply;
    return reply.rfind("{\"ok\":true",0)==0 ? 0 : 1;
  }
  std::cerr << "NeonCompressCLI unavailable. Open NeonCompress and enable local control.\n";
  return 3;
}
