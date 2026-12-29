#pragma once

#include <memory>
#include <string>

namespace mscz {
class FileSystem;
class EngravingConfiguration;

// Registers (in the global IoC): io::IFileSystem, IEngravingConfiguration, IApplication,
// ICryptographicHash, draw::IImageProvider. Call once at start-up, before any score is created.
// Calling it again only updates the resource root.
// resourceRoot: where ":/x" resource paths live in the file system (e.g. "/res").
void registerServices(const std::string& resourceRoot = "/res");

// Access to the concrete objects after registerServices() (null before it).
std::shared_ptr<FileSystem> fileSystem();
std::shared_ptr<EngravingConfiguration> engravingConfiguration();
}
