#ifndef SUIRA_LICENSE_H
#define SUIRA_LICENSE_H

#include "suira_host.h"

#include <string>
#include <string_view>

namespace suira {

std::string ComputeAnonymousDeviceHash();
std::string GetLocalDeviceName();
std::string GetLicensePortalBaseUrl();

RpcResult HandleLicenseStatus(ISuiraStoreBackend& store);
RpcResult HandleLicenseActivate(ISuiraStoreBackend& store, std::string_view licenseKey);
RpcResult HandleLicenseDeactivate(ISuiraStoreBackend& store);
RpcResult HandleLicenseOpenBuy(ISuiraStoreBackend& store, std::string_view hintKey = {});

}  // namespace suira

#endif
