package expo.modules.acmeinstaller

import android.content.ClipData
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

private class InstallException(code: String, message: String) : CodedException(code, message, null)

/**
 * Minimal APK installer bridge for Acme AI Studio Android.
 * Only accepts .apk files inside this app's own cacheDir or filesDir.
 */
class AcmeInstallerModule : Module() {
  private val context
    get() = requireNotNull(appContext.reactContext) { "React context is not available" }

  private fun allowedFile(raw: String): File {
    val cleaned = raw.removePrefix("file://")
    val decoded = try { Uri.decode(cleaned) } catch (_: Throwable) { cleaned }
    val canonical = try { File(decoded).canonicalFile } catch (e: Throwable) {
      throw InstallException("INVALID_APK_PATH", "无法解析安装包路径")
    }
    val ctx = context
    val allowedRoots = listOf(ctx.cacheDir, ctx.filesDir).mapNotNull {
      try { it.canonicalFile } catch (_: Throwable) { null }
    }
    val insideAllowed = allowedRoots.any { root ->
      canonical.path == root.path || canonical.path.startsWith(root.path + File.separator)
    }
    if (!insideAllowed) {
      throw InstallException("PATH_NOT_ALLOWED", "只允许安装本应用私有更新目录内的安装包")
    }
    if (!canonical.name.endsWith(".apk")) {
      throw InstallException("INVALID_APK_TYPE", "文件不是 APK 安装包")
    }
    if (!canonical.isFile || canonical.length() == 0L) {
      throw InstallException("APK_NOT_FOUND", "安装包文件不存在或为空，请重新下载")
    }
    return canonical
  }

  override fun definition() = ModuleDefinition {
    Name("AcmeInstaller")

    Function("canRequestPackageInstalls") { ->
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.packageManager.canRequestPackageInstalls()
      } else {
        true
      }
    }

    AsyncFunction("openInstallPermissionSettings") { ->
      val ctx = context
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES).apply {
          data = Uri.parse("package:" + ctx.packageName)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        try {
          ctx.startActivity(intent)
        } catch (_: Throwable) {
          ctx.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
          })
        }
      }
      true
    }

    AsyncFunction("installApk") { filePath: String ->
      val file = allowedFile(filePath)
      val ctx = context
      val authority = ctx.packageName + ".acme.installer"
      val contentUri: Uri = try {
        FileProvider.getUriForFile(ctx, authority, file)
      } catch (e: Throwable) {
        throw InstallException("PROVIDER_FAILED", "无法为安装包创建系统共享 URI：" + (e.message ?: "unknown"))
      }
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(contentUri, "application/vnd.android.package-archive")
        clipData = ClipData.newRawUri("AcmeAIStudio", contentUri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      try {
        ctx.startActivity(intent)
        true
      } catch (e: Throwable) {
        throw InstallException("INSTALL_INTENT_FAILED", "无法调起系统安装界面：" + (e.message ?: "unknown"))
      }
    }
  }
}
