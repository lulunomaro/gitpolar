package cn.polarbearplan.gitpolar

import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.widget.Toast
import java.util.Locale

object OemKeepAliveHelper {
    private val autoStartTargets = arrayOf(
        "com.oplus.safecenter" to "com.oplus.safecenter.startupapp.StartupAppListActivity",
        "com.oplus.safecenter" to "com.oplus.safecenter.permission.startup.StartupAppListActivity",
        "com.coloros.safecenter" to "com.coloros.safecenter.startupapp.StartupAppListActivity",
        "com.coloros.safecenter" to "com.coloros.safecenter.permission.startup.StartupAppListActivity",
        "com.oplus.battery" to "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity",
        "com.coloros.oppoguardelf" to "com.coloros.powermanager.fuelgaue.PowerUsageModelActivity",
        "com.miui.securitycenter" to "com.miui.permcenter.autostart.AutoStartManagementActivity",
        "com.huawei.systemmanager" to "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
        "com.huawei.systemmanager" to "com.huawei.systemmanager.appcontrol.activity.StartupAppControlActivity",
        "com.hihonor.systemmanager" to "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
        "com.iqoo.secure" to "com.iqoo.secure.ui.phoneoptimize.BgStartUpManager",
        "com.vivo.permissionmanager" to "com.vivo.permissionmanager.activity.BgStartUpManagerActivity",
        "com.samsung.android.lool" to "com.samsung.android.sm.battery.ui.BatteryActivity",
    )

    fun isColorOsFamily(): Boolean {
        val label = "${Build.MANUFACTURER} ${Build.BRAND}".lowercase(Locale.US)
        return listOf("oppo", "oneplus", "realme", "oplus").any { it in label }
    }

    fun detectBrandLabel(): String {
        val label = "${Build.MANUFACTURER} ${Build.BRAND}".lowercase(Locale.US)
        return when {
            listOf("xiaomi", "redmi", "poco").any { it in label } -> "小米 / 澎湃OS"
            listOf("oppo", "oneplus", "realme", "oplus").any { it in label } -> "OPPO / 一加 / 真我"
            "huawei" in label -> "华为 / 鸿蒙"
            "honor" in label || "hihonor" in label -> "荣耀"
            "vivo" in label || "iqoo" in label -> "vivo / iQOO"
            "samsung" in label -> "三星"
            else -> "Android"
        }
    }

    fun areNotificationsFullyEnabled(context: Context): Boolean {
        val nm = context.getSystemService(NotificationManager::class.java) ?: return false
        if (!nm.areNotificationsEnabled()) return false
        if (Build.VERSION.SDK_INT >= 26) {
            val ch = nm.getNotificationChannel("gitpolar_notify_v1")
            if (ch != null && ch.importance == NotificationManager.IMPORTANCE_NONE) return false
        }
        return true
    }

    fun isIgnoringBatteryOptimizations(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < 23) return true
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    fun openBatteryManagementSettings(context: Context) {
        if (Build.VERSION.SDK_INT >= 23 && !isIgnoringBatteryOptimizations(context)) {
            val direct = Intent(
                Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                Uri.parse("package:${context.packageName}")
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (runCatching { context.startActivity(direct) }.isSuccess) return
        }
        val oemPowerTargets = arrayOf(
            Intent().setComponent(ComponentName("com.miui.powerkeeper", "com.miui.powerkeeper.ui.HiddenAppsConfigActivity"))
                .putExtra("package_name", context.packageName)
                .putExtra("package_label", "Gitpolar"),
            Intent().setComponent(ComponentName("com.oplus.battery", "com.oplus.powermanager.fuelgaue.PowerUsageModelActivity")),
            Intent().setComponent(ComponentName("com.coloros.oppoguardelf", "com.coloros.powermanager.fuelgaue.PowerUsageModelActivity")),
            Intent().setComponent(ComponentName("com.iqoo.powersaving", "com.iqoo.powersaving.PowerSavingManagerActivity")),
            Intent().setComponent(ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity")),
        )
        for (candidate in oemPowerTargets) {
            candidate.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val resolved = runCatching { context.packageManager.resolveActivity(candidate, 0) }.getOrNull()
            if (resolved != null && runCatching { context.startActivity(candidate) }.isSuccess) {
                Toast.makeText(context, "请为「Gitpolar」选择「无限制 / 允许完全后台行为」", Toast.LENGTH_LONG).show()
                return
            }
        }
        if (Build.VERSION.SDK_INT >= 23) {
            val listIntent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (runCatching { context.startActivity(listIntent) }.isSuccess) {
                Toast.makeText(context, "请在列表中将「Gitpolar」设为不优化 / 无限制", Toast.LENGTH_LONG).show()
                return
            }
        }
        openAutoStartOrAppDetails(context)
    }

    fun openNotificationSettings(context: Context) {
        val intent = if (Build.VERSION.SDK_INT >= 26) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
        } else {
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
        }.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        runCatching { context.startActivity(intent) }.onFailure {
            Toast.makeText(context, "请在系统设置 → 应用管理 → Gitpolar 中开启通知与桌面角标", Toast.LENGTH_LONG).show()
        }
    }

    fun openAutoStartOrAppDetails(context: Context) {
        for ((pkg, cls) in autoStartTargets) {
            val intent = Intent().setComponent(ComponentName(pkg, cls)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val resolved = runCatching { context.packageManager.resolveActivity(intent, 0) }.getOrNull()
            if (resolved != null) {
                if (runCatching { context.startActivity(intent) }.isSuccess) {
                    Toast.makeText(context, "请为「Gitpolar」开启自启动与允许完全后台行为", Toast.LENGTH_LONG).show()
                    return
                }
            }
        }
        val details = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (runCatching { context.startActivity(details) }.isSuccess) {
            val tip = if (isColorOsFamily()) {
                "请点「耗电管理」开启完全允许后台行为与自启动，并在多任务界面锁定卡片"
            } else {
                "请在「耗电/省电策略」中设为「无限制」并开启自启动"
            }
            Toast.makeText(context, tip, Toast.LENGTH_LONG).show()
        } else {
            Toast.makeText(context, "请前往系统设置 → 应用管理 → Gitpolar → 开启自启动与无限制后台电量", Toast.LENGTH_LONG).show()
        }
    }
}
