#!/bin/sh
# Usage: sh scripts/firebase.sh <firebase-tools args>
# Runs the repo-pinned firebase-tools (node_modules) with a Java runtime for the
# emulators. Uses JAVA_HOME if set, else the JDK bundled with Android Studio.
# Example: sh scripts/firebase.sh emulators:start --project demo-beeradvent
set -e
if [ -z "$JAVA_HOME" ]; then
  AS_JBR="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
  if [ -x "$AS_JBR/bin/java" ]; then JAVA_HOME="$AS_JBR"; fi
fi
if [ -n "$JAVA_HOME" ]; then
  export JAVA_HOME
  PATH="$JAVA_HOME/bin:$PATH"
  export PATH
fi
cd "$(dirname "$0")/.."
exec ./node_modules/.bin/firebase "$@"
