// std::filesystem implementation of muse::io::IFileSystem (no Qt).
// Works over Emscripten MEMFS and natively on Linux.
//
// Resource paths: any path that starts with ":/" is mapped to "<resourceRoot>/" + rest.
// Example: ":/fonts/leland/metadata.json" -> "/res/fonts/leland/metadata.json".
// (Set the root to "/:" to get PLAN.md's "/:/..." layout.)
#pragma once

#include <map>
#include <memory>
#include <mutex>
#include <fstream>
#include <string>

#include "global/io/ifilesystem.h"

namespace mscz {
class FileSystem : public muse::io::IFileSystem
{
public:
    explicit FileSystem(std::string resourceRoot = "/res");
    ~FileSystem() override;

    void setResourceRoot(const std::string& root);
    const std::string& resourceRoot() const { return m_resourceRoot; }

    muse::Ret exists(const muse::io::path_t& path) const override;
    muse::Ret remove(const muse::io::path_t& path, bool onlyIfEmpty = false) override;
    muse::Ret clear(const muse::io::path_t& path) override;
    muse::Ret copy(const muse::io::path_t& src, const muse::io::path_t& dst, bool replace = false) override;
    muse::Ret move(const muse::io::path_t& src, const muse::io::path_t& dst, bool replace = false) override;

    muse::Ret makePath(const muse::io::path_t& path) const override;
    muse::Ret makeLink(const muse::io::path_t& targetPath, const muse::io::path_t& linkPath) const override;

    muse::io::EntryType entryType(const muse::io::path_t& path) const override;

    muse::RetVal<uint64_t> fileSize(const muse::io::path_t& path) const override;

    muse::RetVal<muse::io::paths_t> scanFiles(const muse::io::path_t& rootDir, const std::vector<std::string>& filters,
                                              muse::io::ScanMode mode = muse::io::ScanMode::FilesInCurrentDirAndSubdirs) const override;

    void setAttribute(const muse::io::path_t& path, Attribute attribute) const override;
    bool setPermissionsAllowedForAll(const muse::io::path_t& path) const override;

    muse::RetVal<muse::ByteArray> readFile(const muse::io::path_t& filePath) const override;
    muse::Ret readFile(const muse::io::path_t& filePath, muse::ByteArray& data) const override;
    muse::Ret writeFile(const muse::io::path_t& filePath, const muse::ByteArray& data) override;

    muse::RetVal<muse::io::StreamId> openStream(const muse::io::path_t& filePath, muse::io::OpenMode mode) override;
    muse::Ret writeToStream(muse::io::StreamId fileId, const muse::ByteArray& data,
                            uint64_t offset = muse::io::STREAM_POS_CURRENT) override;
    muse::Ret closeStream(muse::io::StreamId fileId) override;

    muse::io::path_t canonicalFilePath(const muse::io::path_t& filePath) const override;
    muse::io::path_t absolutePath(const muse::io::path_t& filePath) const override;
    muse::io::path_t absoluteFilePath(const muse::io::path_t& filePath) const override;
    muse::DateTime birthTime(const muse::io::path_t& filePath) const override;
    muse::DateTime lastModified(const muse::io::path_t& filePath) const override;
    muse::Ret isWritable(const muse::io::path_t& filePath) const override;

private:
    static bool isResourcePath(const std::string& s);
    std::string real(const muse::io::path_t& p) const;   // maps ":/x" to "<root>/x"
    muse::Ret copyRecursively(const std::string& src, const std::string& dst) const;
    muse::Ret removeAny(const std::string& realPath, bool onlyIfEmpty);

    std::string m_resourceRoot;

    mutable std::mutex m_streamsMutex;
    std::map<muse::io::StreamId, std::unique_ptr<std::ofstream> > m_streams;
    muse::io::StreamId m_nextStreamId = 1;
};
}
