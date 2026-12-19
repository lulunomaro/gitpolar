package cn.polarbearplan.gitpolar

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class NetConnReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action == Intent.ACTION_TIME_CHANGED || action == Intent.ACTION_TIMEZONE_CHANGED) {
            PushPrefs.serverTimeDiffMs = 0L
        }
        val appCtx = context.applicationContext
        if (PushPrefs.isLoggedIn(appCtx) && PushPrefs.isBackgroundPushEnabled(appCtx) && PushPrefs.getCookieHeader(appCtx).isNotBlank()) {
            GitpolarPushService.startIfAllowed(appCtx)
        }
    }
}
