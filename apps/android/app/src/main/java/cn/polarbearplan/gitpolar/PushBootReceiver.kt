package cn.polarbearplan.gitpolar

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class PushBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val appCtx = context.applicationContext
        if (!PushPrefs.isBackgroundPushEnabled(appCtx) || !PushPrefs.isLoggedIn(appCtx) || PushPrefs.getCookieHeader(appCtx).isBlank()) {
            return
        }
        GitpolarPushService.ensureChannels(appCtx)
        PushKeepAliveJobService.schedulePeriodic(appCtx)
        GitpolarPushService.startIfAllowed(appCtx)
        if (intent.action == ACTION_KEEPALIVE_PULSE) {
            val pending = goAsync()
            Thread({
                try {
                    if (!GitpolarPushService.streamConnected) {
                        GitpolarPushService.pollChangesOnce(appCtx)
                    }
                } finally {
                    pending.finish()
                }
            }, "gitpolar-wake-poll").apply {
                isDaemon = true
                start()
            }
        }
    }

    companion object {
        const val ACTION_KEEPALIVE_PULSE = "cn.polarbearplan.gitpolar.ACTION_KEEPALIVE_PULSE"
    }
}
