// /etc/ld.so.preload: a JVM starting gradle (./gradlew, gradle, a script that runs either) goes to `shared-build gate`,
// which runs the build beside this container. Every other process returns from the first line.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#ifndef GATE
#define GATE "/usr/local/bin/shared-build"
#endif

static const char *base(const char *path) {
  const char *slash = strrchr(path, '/');
  return slash ? slash + 1 : path;
}

static int starts_gradle(int argc, char **argv) {
  for (int i = 1; i < argc; i++) {
    if (!strcmp(argv[i], "org.gradle.wrapper.GradleWrapperMain") || !strcmp(argv[i], "org.gradle.launcher.GradleMain"))
      return 1;
    if (!strcmp(argv[i], "-jar") && i + 1 < argc) {
      const char *jar = base(argv[i + 1]);
      return !strcmp(jar, "gradle-wrapper.jar") || !strncmp(jar, "gradle-gradle-cli-main", 22);
    }
  }
  return 0;
}

// the host's list of tools it takes; without it build runs are off and nothing changes
static int handed_over(void) {
  const char *home = getenv("HOME");
  char path[4096], line[64];
  snprintf(path, sizeof path, "%s/.local/state/agent-builds/shims/tools", home ? home : "/home/agent");
  FILE *list = fopen(path, "re");
  if (!list) return 0;
  int found = 0;
  while (!found && fgets(line, sizeof line, list)) found = !strcmp(line, "gradle\n");
  fclose(list);
  return found;
}

__attribute__((constructor)) static void build_gate(int argc, char **argv) {
  if (argc < 2 || !argv || strcmp(base(argv[0]), "java")) return;
  if (getenv("AGENTLAB_BUILD_JOB") || getenv("AGENTLAB_BUILD_HERE")) return;
  if (!starts_gradle(argc, argv) || !handed_over() || access(GATE, X_OK)) return;
  char **call = calloc((size_t)argc + 5, sizeof *call);
  if (!call) return;
  call[0] = (char *)GATE;
  call[1] = "gate";
  call[2] = "gradle";
  call[3] = "--";
  memcpy(call + 4, argv, (size_t)argc * sizeof *argv);
  execv(GATE, call);
  free(call);  // it could not start: gradle runs here
}
