# WebView2 Loader provenance

- NuGet package: Microsoft.Web.WebView2 1.0.4370.26 (Microsoft)
- Source package SHA-256: 1C0DACAC84B70109B3FD42F90C53A0BA942ABC3A87590D7A4E0CCD86E4A06CF4
- Vendored file: runtimes/win-x64/native/WebView2Loader.dll
- Vendored DLL SHA-256: 37996D81F0F3A13E93549F74F722FCE25D70B00E93E4A470C34B75D7231BFD1D
- License: assets/licenses/WebView2Loader.LICENSE.txt (from the same NuGet package)

The Loader is packaged beside suira-host.exe and invokes the public WebView2 environment-creation API against the installed Evergreen Runtime. It is not the browser Runtime itself. When updating this dependency, verify the x64 Loader, package and DLL hashes, license, and the real-host smoke test.
