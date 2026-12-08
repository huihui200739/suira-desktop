#pragma once

#include "suira_host.h"

namespace suira {

class NativeStore;

// Use from the host UI thread. The transport supplies the authenticated window role.
class WorkspaceIpcRouter {
public:
    WorkspaceIpcRouter(std::wstring userDataDir, std::wstring appRootDir);
    // The supplied store must already be open on userDataDir/suira.db and outlive the router.
    WorkspaceIpcRouter(std::wstring userDataDir, std::wstring appRootDir, NativeStore& store);
    ~WorkspaceIpcRouter();

    WorkspaceIpcRouter(const WorkspaceIpcRouter&) = delete;
    WorkspaceIpcRouter& operator=(const WorkspaceIpcRouter&) = delete;

    bool handles(std::string_view channel) const noexcept;
    RpcResult dispatch(std::string_view channel, std::string_view argsJson, IpcRole caller);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace suira
