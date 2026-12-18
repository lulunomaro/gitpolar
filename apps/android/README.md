# Gitpolar Android

原生 WebView 工作台，入口是 `https://work.polarbearplan.cn/login/?returnTo=%2F%23%2Fworkbench`。应用保留登录 Cookie，支持内外网地址切换、文件选择、相机上传、下载和双源版本检查。

## 本地构建

签名文件位于仓库外的 `%USERPROFILE%\.gitpolar-android-signing\`。在 `apps/android/signing.properties` 中只保存本机忽略文件引用，不把证书或密码加入仓库。

```powershell
./gradlew test
./gradlew assembleRelease
./build-release.ps1
```

发布脚本输出 `releases/gitpolar-android-v<version>.apk` 和 `releases/latest.json`，并调用 `apksigner` 与 `aapt2` 做验签和包信息检查。
