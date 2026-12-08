plugins {
    java
    id("org.jetbrains.intellij.platform") version "2.10.5"
}

group = "dev.humanscript"
version = "0.1.0"

repositories {
    mavenCentral()
    intellijPlatform { defaultRepositories() }
}

dependencies {
    intellijPlatform {
        val ideaPath = providers.environmentVariable("INTELLIJ_IDEA_PATH").orNull
        if (ideaPath == null) intellijIdea("2025.3.2") else local(ideaPath)
        bundledPlugin("com.intellij.java")
    }
}

java {
    toolchain { languageVersion.set(JavaLanguageVersion.of(21)) }
}

sourceSets.main { java.srcDir("src/ide/java") }

tasks.processResources {
    from("../hs-cli/src/editor-keywords.json")
}

intellijPlatform {
    buildSearchableOptions = false
    instrumentCode = false
    pluginConfiguration {
        ideaVersion {
            sinceBuild = "253"
            untilBuild = "253.*"
        }
    }
}

tasks.withType<JavaCompile>().configureEach {
    options.encoding = "UTF-8"
}

val checkHumanWorkflow by tasks.registering(JavaExec::class) {
    group = "verification"
    description = "Validate the native workflow after HumanScript sync."
    val fixtures = sourceSets.test.get()
    dependsOn(tasks.testClasses)
    classpath = fixtures.runtimeClasspath + sourceSets.main.get().compileClasspath
    mainClass = "dev.humanscript.idea.WorkflowSmoke"
    javaLauncher = javaToolchains.launcherFor { languageVersion.set(JavaLanguageVersion.of(21)) }
}

tasks.test {
    dependsOn(checkHumanWorkflow)
    exclude("**/WorkflowSmoke.class")
}
