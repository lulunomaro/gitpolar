import java.util.Properties

plugins { id("com.android.application") }

val versionProperties = Properties().apply { load(rootProject.file("version.properties").inputStream()) }
val signingProperties = rootProject.file("signing.properties")
val signing = Properties().apply { if (signingProperties.exists()) load(signingProperties.inputStream()) }

android { namespace = "cn.polarbearplan.gitpolar"; compileSdk = 36
    defaultConfig { applicationId = "cn.polarbearplan.gitpolar"; minSdk = 26; targetSdk = 36; versionCode = versionProperties["VERSION_CODE"].toString().toInt(); versionName = versionProperties["VERSION_NAME"].toString(); testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"; vectorDrawables.useSupportLibrary = true }
    buildFeatures { buildConfig = true }
    signingConfigs { if (signing.isNotEmpty()) create("release") { storeFile = file(signing["storeFile"]!!); storePassword = signing["storePassword"].toString(); keyAlias = signing["keyAlias"].toString(); keyPassword = signing["keyPassword"].toString() } }
    buildTypes { release { isMinifyEnabled = false; isShrinkResources = false; if (signing.isNotEmpty()) signingConfig = signingConfigs.getByName("release") } }
    packaging { resources.excludes += "/META-INF/{AL2.0,LGPL2.1}" }
    testOptions { unitTests.isReturnDefaultValues = true }
}

dependencies {
    implementation("androidx.core:core-ktx:1.18.0")
    implementation("androidx.activity:activity-ktx:1.11.0")
    implementation("androidx.browser:browser:1.8.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.dynamicanimation:dynamicanimation:1.1.0")
    implementation("com.google.android.material:material:1.13.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    testImplementation("org.jetbrains.kotlin:kotlin-test:2.2.21")
    testImplementation("junit:junit:4.13.2")
}
