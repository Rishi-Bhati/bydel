plugins {
    id("org.jetbrains.kotlin.jvm") version "2.4.21" apply false
    id("com.android.library") version "9.4.1" apply false
}

val releaseGroup = (findProperty("group") as? String)?.takeIf { it.isNotBlank() } ?: "com.bydel.client"
val releaseVersion = (findProperty("version") as? String)?.takeIf { it.isNotBlank() && it != "unspecified" } ?: "0.1.0"

allprojects {
    group = releaseGroup
    version = releaseVersion
}
