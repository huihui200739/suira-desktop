#ifndef SUIRA_LICENSE_H
#define SUIRA_LICENSE_H

#include "suira_host.h"

#include <string>
#include <string_view>

namespace suira {

std::string ComputeAnonymousDeviceHash();
std::string GetLocalDeviceName();
std::string GetLicensePortalBaseUrl();

bool RegisterSuiraUriProtocol(const std::wstring& exePath);
std::string ExtractKeyFromProtocolUri(std::wstring_view uri);
bool SavePendingLicenseKey(const std::wstring& userDataDir, std::string_view licenseKey);
std::string ConsumePendingLicenseKey(const std::wstring& userDataDir);

RpcResult HandleLicenseStatus(ISuiraStoreBackend& store, const std::wstring& userDataDir = {});
RpcResult HandleLicenseConsumeTrial(ISuiraStoreBackend& store, std::string_view featureId);
RpcResult HandleLicenseActivate(ISuiraStoreBackend& store, std::string_view licenseKey);
RpcResult HandleLicenseDeactivate(ISuiraStoreBackend& store);
RpcResult HandleLicenseOpenBuy(ISuiraStoreBackend& store, std::string_view hintKey = {});

}  // namespace suira

#endif
