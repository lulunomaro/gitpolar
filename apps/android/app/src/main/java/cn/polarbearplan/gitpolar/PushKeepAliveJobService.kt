package cn.polarbearplan.gitpolar

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context

class PushKeepAliveJobService : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        val appCtx = applicationContext
        if (!PushPrefs.isBackgroundPushEnabled(appCtx) || !PushPrefs.isLoggedIn(appCtx) || PushPrefs.getCookieHeader(appCtx).isBlank()) {
            return false
        }
        GitpolarPushService.startIfAllowed(appCtx)
        Thread({
            try {
                if (!GitpolarPushService.streamConnected) {
                    GitpolarPushService.pollChangesOnce(appCtx)
                }
            } finally {
                if (!GitpolarPushService.serviceRunning) {
                    scheduleFastRecovery(appCtx, 60_000L)
                }
                jobFinished(params, false)
            }
        }, "gitpolar-job-poll").apply {
            isDaemon = true
            start()
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean = true

    companion object {
        const val JOB_ID_PERIODIC = 4101
        const val JOB_ID_RECOVERY = 4102

        fun schedulePeriodic(context: Context) {
            runCatching {
                val appCtx = context.applicationContext
                if (!PushPrefs.isBackgroundPushEnabled(appCtx) || !PushPrefs.isLoggedIn(appCtx) || PushPrefs.getCookieHeader(appCtx).isBlank()) {
                    cancelAll(appCtx)
                    return
                }
                val scheduler = appCtx.getSystemService(JobScheduler::class.java) ?: return
                if (scheduler.allPendingJobs.any { it.id == JOB_ID_PERIODIC }) return
                scheduler.schedule(
                    JobInfo.Builder(JOB_ID_PERIODIC, ComponentName(appCtx, PushKeepAliveJobService::class.java))
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setPersisted(true)
                        .setPeriodic(15 * 60 * 1000L)
                        .build()
                )
            }
        }

        fun scheduleFastRecovery(context: Context, delayMs: Long) {
            runCatching {
                val appCtx = context.applicationContext
                if (!PushPrefs.isBackgroundPushEnabled(appCtx) || !PushPrefs.isLoggedIn(appCtx) || PushPrefs.getCookieHeader(appCtx).isBlank()) return
                val scheduler = appCtx.getSystemService(JobScheduler::class.java) ?: return
                val safeDelay = delayMs.coerceAtLeast(1_500L)
                scheduler.schedule(
                    JobInfo.Builder(JOB_ID_RECOVERY, ComponentName(appCtx, PushKeepAliveJobService::class.java))
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setMinimumLatency(safeDelay)
                        .setOverrideDeadline(safeDelay + 15_000L)
                        .setBackoffCriteria(15_000L, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
                        .build()
                )
            }
        }

        fun cancelAll(context: Context) {
            runCatching {
                val scheduler = context.applicationContext.getSystemService(JobScheduler::class.java) ?: return
                scheduler.cancel(JOB_ID_PERIODIC)
                scheduler.cancel(JOB_ID_RECOVERY)
            }
        }
    }
}
