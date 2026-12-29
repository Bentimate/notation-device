#include "filesystem.h"

#include <filesystem>
#include <ctime>
#include <sys/stat.h>

#include "global/io/ioretcodes.h"
#include "global/types/datetime.h"

namespace fs = std::filesystem;
using namespace muse;
using namespace muse::io;

namespace mscz {
namespace {
// Simple glob: '*' and '?' (what QDir name filters used here need). Case-sensitive, like Qt on Unix.
bool globMatch(const char* p, const char* s)
{
    while (*p) {
        if (*p == '*') {
            while (*p == '*') {
                ++p;
            }
            if (!*p) {
                return true;
            }
            for (; *s; ++s) {
                if (globMatch(p, s)) {
                    return true;
                }
            }
            return false;
        }
        if (!*s || (*p != '?' && *p != *s)) {
            return false;
        }
        ++p;
        ++s;
    }
    return *s == '\0';
}

bool matchesFilters(const std::string& name, const std::vector<std::string>& filters)
{
    if (filters.empty()) {
        return true;
    }
    for (const std::string& f : filters) {
        if (globMatch(f.c_str(), name.c_str())) {
            return true;
        }
    }
    return false;
}

DateTime toDateTime(const std::string& realPath)
{
    struct stat st;
    if (::stat(realPath.c_str(), &st) != 0) {
        return DateTime();
    }
    time_t t = st.st_mtime;
    struct tm tmv;
    if (!localtime_r(&t, &tmv)) {
        return DateTime();
    }
    return DateTime(Date(tmv.tm_year + 1900, tmv.tm_mon + 1, tmv.tm_mday), Time(tmv.tm_hour, tmv.tm_min, tmv.tm_sec));
}

std::string stripTrailingSlashes(std::string s)
{
    while (s.size() > 1 && s.back() == '/') {
        s.pop_back();
    }
    return s;
}
}

FileSystem::FileSystem(std::string resourceRoot)
    : m_resourceRoot(stripTrailingSlashes(std::move(resourceRoot)))
{
}

FileSystem::~FileSystem()
{
    std::lock_guard<std::mutex> lock(m_streamsMutex);
    for (auto& [id, f] : m_streams) {
        f->close();
    }
    m_streams.clear();
}

void FileSystem::setResourceRoot(const std::string& root)
{
    m_resourceRoot = stripTrailingSlashes(root);
}

bool FileSystem::isResourcePath(const std::string& s)
{
    return s.size() >= 2 && s[0] == ':' && s[1] == '/';
}

std::string FileSystem::real(const path_t& p) const
{
    const std::string& s = p.toStdString();
    if (isResourcePath(s)) {
        return m_resourceRoot + s.substr(1);   // keeps the leading '/'
    }
    return s;
}

Ret FileSystem::exists(const path_t& path) const
{
    std::error_code ec;
    if (!fs::exists(real(path), ec) || ec) {
        return make_ret(Err::FSNotExist);
    }
    return make_ret(Err::NoError);
}

Ret FileSystem::removeAny(const std::string& rp, bool onlyIfEmpty)
{
    std::error_code ec;
    if (!fs::exists(fs::symlink_status(rp, ec)) || ec) {
        return make_ret(Err::NoError);
    }

    if (fs::is_directory(rp, ec) && !fs::is_symlink(rp, ec)) {
        if (onlyIfEmpty) {
            if (!fs::is_empty(rp, ec)) {
                return make_ret(Err::FSDirNotEmptyError);
            }
            if (!fs::remove(rp, ec) || ec) {
                return make_ret(Err::FSRemoveError);
            }
            return make_ok();
        }
        fs::remove_all(rp, ec);
        if (ec) {
            return make_ret(Err::FSRemoveError);
        }
        return make_ok();
    }

    if (!fs::remove(rp, ec) || ec) {
        return make_ret(Err::FSRemoveError);
    }
    return make_ok();
}

Ret FileSystem::remove(const path_t& path, bool onlyIfEmpty)
{
    return removeAny(real(path), onlyIfEmpty);
}

Ret FileSystem::clear(const path_t& path)
{
    const std::string rp = real(path);
    std::error_code ec;
    if (!fs::exists(rp, ec)) {
        return make_ok();
    }

    std::vector<fs::path> entries;
    for (fs::directory_iterator it(rp, ec), end; !ec && it != end; it.increment(ec)) {
        entries.push_back(it->path());
    }
    if (ec) {
        return make_ret(Err::FSClearError);
    }

    for (const fs::path& e : entries) {
        fs::remove_all(e, ec);
        if (ec) {
            return make_ret(Err::FSRemoveError);
        }
    }
    return make_ok();
}

Ret FileSystem::copyRecursively(const std::string& src, const std::string& dst) const
{
    std::error_code ec;
    if (fs::is_directory(src, ec)) {
        fs::create_directories(dst, ec);
        if (ec) {
            return make_ret(Err::FSMakingError);
        }
        std::vector<fs::path> entries;
        for (fs::directory_iterator it(src, ec), end; !ec && it != end; it.increment(ec)) {
            entries.push_back(it->path());
        }
        if (ec) {
            return make_ret(Err::FSCopyError);
        }
        for (const fs::path& e : entries) {
            Ret r = copyRecursively(e.string(), (fs::path(dst) / e.filename()).string());
            if (!r) {
                return r;
            }
        }
        return make_ret(Err::NoError);
    }

    fs::copy_file(src, dst, fs::copy_options::overwrite_existing, ec);
    if (ec) {
        return make_ret(Err::FSCopyError);
    }
    return make_ret(Err::NoError);
}

Ret FileSystem::copy(const path_t& src, const path_t& dst, bool replace)
{
    const std::string s = real(src), d = real(dst);
    std::error_code ec;
    if (!fs::exists(s, ec)) {
        return make_ret(Err::FSNotExist);
    }
    if (fs::exists(d, ec)) {
        if (!replace) {
            return make_ret(Err::FSAlreadyExists);
        }
        Ret r = removeAny(d, false);
        if (!r) {
            return r;
        }
    }
    return copyRecursively(s, d);
}

Ret FileSystem::move(const path_t& src, const path_t& dst, bool replace)
{
    const std::string s = real(src), d = real(dst);
    std::error_code ec;
    if (!fs::exists(s, ec)) {
        return make_ret(Err::FSNotExist);
    }
    if (fs::exists(d, ec)) {
        if (!replace) {
            return make_ret(Err::FSAlreadyExists);
        }
        Ret r = removeAny(d, false);
        if (!r) {
            return r;
        }
    }
    fs::rename(s, d, ec);
    if (ec) {
        return make_ret(Err::FSMoveErrors);
    }
    return make_ret(Err::NoError);
}

Ret FileSystem::makePath(const path_t& path) const
{
    std::error_code ec;
    fs::create_directories(real(path), ec);
    if (ec) {
        return make_ret(Err::FSMakingError);
    }
    return make_ret(Err::NoError);
}

Ret FileSystem::makeLink(const path_t& targetPath, const path_t& linkPath) const
{
    std::error_code ec;
    fs::create_symlink(real(targetPath), real(linkPath), ec);
    return ec ? make_ret(Err::FSMakingError) : make_ret(Err::NoError);
}

EntryType FileSystem::entryType(const path_t& path) const
{
    std::error_code ec;
    const std::string rp = real(path);
    if (fs::is_regular_file(rp, ec)) {
        return EntryType::File;
    }
    if (fs::is_directory(rp, ec)) {
        return EntryType::Dir;
    }
    return EntryType::Undefined;
}

RetVal<uint64_t> FileSystem::fileSize(const path_t& path) const
{
    RetVal<uint64_t> rv;
    rv.ret = exists(path);
    if (!rv.ret) {
        return rv;
    }
    std::error_code ec;
    const std::string rp = real(path);
    if (fs::is_regular_file(rp, ec)) {
        auto sz = fs::file_size(rp, ec);
        rv.val = ec ? 0 : static_cast<uint64_t>(sz);
    } else {
        rv.val = 0;
    }
    return rv;
}

RetVal<paths_t> FileSystem::scanFiles(const path_t& rootDir, const std::vector<std::string>& filters, ScanMode mode) const
{
    RetVal<paths_t> result;
    Ret ret = exists(rootDir);
    if (!ret) {
        result.ret = ret;
        return result;
    }

    const std::string rootReal = real(rootDir);
    // Results keep the caller's spelling of the root (so ":/..." stays ":/...").
    const std::string rootOut = stripTrailingSlashes(rootDir.toStdString());

    auto emit = [&](const fs::path& p) {
        std::string rel = p.lexically_relative(rootReal).generic_string();
        result.val.push_back(path_t(rootOut + "/" + rel));
    };

    std::error_code ec;
    if (mode == ScanMode::FilesInCurrentDirAndSubdirs) {
        for (fs::recursive_directory_iterator it(rootReal, ec), end; !ec && it != end; it.increment(ec)) {
            std::error_code ec2;
            if (it->is_regular_file(ec2) && matchesFilters(it->path().filename().string(), filters)) {
                emit(it->path());
            }
        }
    } else {
        const bool wantFiles = mode == ScanMode::FilesInCurrentDir || mode == ScanMode::FilesAndFoldersInCurrentDir;
        const bool wantDirs = mode == ScanMode::FoldersInCurrentDir || mode == ScanMode::FilesAndFoldersInCurrentDir;
        for (fs::directory_iterator it(rootReal, ec), end; !ec && it != end; it.increment(ec)) {
            std::error_code ec2;
            const bool isFile = it->is_regular_file(ec2);
            const bool isDir = it->is_directory(ec2);
            if (((wantFiles && isFile) || (wantDirs && isDir)) && matchesFilters(it->path().filename().string(), filters)) {
                emit(it->path());
            }
        }
    }

    result.ret = make_ret(Err::NoError);
    return result;
}

void FileSystem::setAttribute(const path_t&, Attribute) const
{
    // no-op
}

bool FileSystem::setPermissionsAllowedForAll(const path_t&) const
{
    return true;
}

RetVal<ByteArray> FileSystem::readFile(const path_t& filePath) const
{
    RetVal<ByteArray> result;
    Ret ret = exists(filePath);
    if (!ret) {
        result.ret = ret;
        return result;
    }
    result.ret = readFile(filePath, result.val);
    return result;
}

Ret FileSystem::readFile(const path_t& filePath, ByteArray& data) const
{
    const std::string rp = real(filePath);
    std::error_code ec;
    std::ifstream f(rp, std::ios::binary);
    if (!f.is_open() || !fs::is_regular_file(rp, ec)) {
        Ret ret = make_ret(Err::FSReadError);
        ret.setText("cannot open " + filePath.toStdString());
        return ret;
    }

    f.seekg(0, std::ios::end);
    const std::streamoff size = f.tellg();
    f.seekg(0, std::ios::beg);
    if (size < 0) {
        return make_ret(Err::FSReadError);
    }

    data.resize(static_cast<size_t>(size));
    if (size > 0) {
        f.read(reinterpret_cast<char*>(data.data()), size);
        if (f.gcount() != size) {
            Ret ret = make_ret(Err::FSReadError);
            ret.setText("short read " + filePath.toStdString());
            return ret;
        }
    }
    return make_ok();
}

Ret FileSystem::writeFile(const path_t& filePath, const ByteArray& data)
{
    std::ofstream f(real(filePath), std::ios::binary | std::ios::trunc);
    if (!f.is_open()) {
        Ret ret = make_ret(Err::FSWriteError);
        ret.setText("cannot open " + filePath.toStdString());
        return ret;
    }
    if (data.size() > 0) {
        f.write(reinterpret_cast<const char*>(data.constData()), static_cast<std::streamsize>(data.size()));
    }
    f.close();
    if (f.fail()) {
        return make_ret(Err::FSWriteError);
    }
    return make_ok();
}

RetVal<StreamId> FileSystem::openStream(const path_t& filePath, OpenMode mode)
{
    RetVal<StreamId> result;
    auto f = std::make_unique<std::ofstream>();
    std::ios::openmode m = std::ios::binary | std::ios::out;
    m |= (mode == OpenMode::Append) ? std::ios::app : std::ios::trunc;
    f->open(real(filePath), m);
    if (!f->is_open()) {
        result.ret = make_ret(Err::FSWriteError);
        result.ret.setText("cannot open " + filePath.toStdString());
        return result;
    }

    std::lock_guard<std::mutex> lock(m_streamsMutex);
    StreamId id = m_nextStreamId++;
    m_streams.emplace(id, std::move(f));
    result.ret = make_ret(Err::NoError);
    result.val = id;
    return result;
}

Ret FileSystem::writeToStream(StreamId fileId, const ByteArray& data, uint64_t offset)
{
    std::lock_guard<std::mutex> lock(m_streamsMutex);
    auto it = m_streams.find(fileId);
    if (it == m_streams.end()) {
        return make_ret(Err::FSWriteError);
    }
    std::ofstream& f = *it->second;
    if (offset != STREAM_POS_CURRENT) {
        f.seekp(static_cast<std::streamoff>(offset));
        if (f.fail()) {
            return make_ret(Err::FSWriteError);
        }
    }
    f.write(reinterpret_cast<const char*>(data.constData()), static_cast<std::streamsize>(data.size()));
    if (f.fail()) {
        return make_ret(Err::FSWriteError);
    }
    return make_ret(Err::NoError);
}

Ret FileSystem::closeStream(StreamId fileId)
{
    std::lock_guard<std::mutex> lock(m_streamsMutex);
    auto it = m_streams.find(fileId);
    if (it == m_streams.end()) {
        return make_ret(Err::FSWriteError);
    }
    it->second->close();
    m_streams.erase(it);
    return make_ret(Err::NoError);
}

path_t FileSystem::canonicalFilePath(const path_t& filePath) const
{
    // Like QFileInfo::canonicalFilePath: empty if the file doesn't exist.
    const std::string& s = filePath.toStdString();
    std::error_code ec;
    if (isResourcePath(s)) {
        return fs::exists(real(filePath), ec) ? filePath : path_t();
    }
    fs::path c = fs::canonical(s, ec);
    return ec ? path_t() : path_t(c.generic_string());
}

path_t FileSystem::absoluteFilePath(const path_t& filePath) const
{
    const std::string& s = filePath.toStdString();
    if (isResourcePath(s)) {
        return filePath;
    }
    std::error_code ec;
    fs::path a = fs::absolute(s, ec);
    if (ec) {
        return filePath;
    }
    return path_t(a.lexically_normal().generic_string());
}

path_t FileSystem::absolutePath(const path_t& filePath) const
{
    const std::string abs = absoluteFilePath(filePath).toStdString();
    const size_t pos = abs.find_last_of('/');
    if (pos == std::string::npos) {
        return path_t();
    }
    return path_t(pos == 0 ? std::string("/") : abs.substr(0, pos));
}

DateTime FileSystem::birthTime(const path_t& filePath) const
{
    return toDateTime(real(filePath));   // no portable birth time; use mtime
}

DateTime FileSystem::lastModified(const path_t& filePath) const
{
    return toDateTime(real(filePath));
}

Ret FileSystem::isWritable(const path_t& filePath) const
{
    const std::string rp = real(filePath);
    std::error_code ec;
    const bool existed = fs::exists(rp, ec);

    std::ofstream f(rp, std::ios::binary | std::ios::app);   // append: doesn't modify existing content
    if (!f.is_open()) {
        Ret ret = make_ret(Err::FSWriteError);
        ret.setText("not writable " + filePath.toStdString());
        return ret;
    }
    f.close();
    if (!existed) {
        fs::remove(rp, ec);
    }
    return make_ok();
}
}
