package cn.polarbearplan.gitpolar

import android.app.Notification
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import java.util.Locale

object LauncherBadgeHelper {
    fun applyNotificationMiuiBadge(notification: Notification, count: Int) {
        runCatching {
            val extra = notification.javaClass.getDeclaredField("extraNotification").get(notification)
            extra?.javaClass?.getDeclaredMethod("setMessageCount", Int::class.javaPrimitiveType)
                ?.invoke(extra, count.coerceAtLeast(0))
        }
    }

    fun applyLauncherBadge(context: Context, count: Int) {
        val safeCount = count.coerceAtLeast(0)
        val appCtx = context.applicationContext
        val brand = "${Build.MANUFACTURER} ${Build.BRAND}".lowercase(Locale.US)
        val launchClass = runCatching {
            appCtx.packageManager.getLaunchIntentForPackage(appCtx.packageName)?.component?.className
        }.getOrNull() ?: MainActivity::class.java.name

        if (brand.contains("huawei") || brand.contains("honor")) {
            runCatching {
                val bundle = Bundle().apply {
                    putString("package", appCtx.packageName)
                    putString("class", launchClass)
                    putInt("badgenumber", safeCount)
                }
                val uri = Uri.parse(
                    if (brand.contains("honor")) "content://com.hihonor.android.launcher.settings/badge/"
                    else "content://com.huawei.android.launcher.settings/badge/"
                )
                appCtx.contentResolver.call(uri, "change_badge", null, bundle)
            }
        }
        if (brand.contains("oppo") || brand.contains("oneplus") || brand.contains("realme") || brand.contains("oplus")) {
            runCatching {
                val bundle = Bundle().apply { putInt("app_badge_count", safeCount) }
                appCtx.contentResolver.call(
                    Uri.parse("content://com.android.badge/badge"),
                    "setAppBadgeCount",
                    null,
                    bundle,
                )
            }
        }
        if (brand.contains("vivo") || brand.contains("iqoo")) {
            runCatching {
                val intent = Intent("launcher.action.CHANGE_APPLICATION_NOTIFICATION_NUM").apply {
                    putExtra("packageName", appCtx.packageName)
                    putExtra("className", launchClass)
                    putExtra("notificationNum", safeCount)
                }
                appCtx.sendBroadcast(intent)
            }
        }
        if (brand.contains("samsung") || brand.contains("sony")) {
            runCatching {
                val intent = Intent("android.intent.action.BADGE_COUNT_UPDATE").apply {
                    putExtra("badge_count", safeCount)
                    putExtra("badge_count_package_name", appCtx.packageName)
                    putExtra("badge_count_class_name", launchClass)
                }
                appCtx.sendBroadcast(intent)
            }
        }
    }
}
