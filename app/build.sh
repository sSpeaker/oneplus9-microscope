#!/bin/sh
# Build the Microscope APK without Gradle: javac -> d8 -> aapt2 link -> zipalign -> apksigner.
set -e
cd "$(dirname "$0")"
SDK=/opt/android-sdk; BT=$SDK/build-tools/35.0.0; JAR=$SDK/platforms/android-34/android.jar
export JAVA_HOME=/usr/lib/jvm/java-21-openjdk-amd64; export PATH=$JAVA_HOME/bin:$PATH
rm -rf build && mkdir -p build/classes build/dex
javac --release 17 -encoding UTF-8 -classpath "$JAR" -d build/classes $(find src -name '*.java')
"$BT/d8" --min-api 30 --lib "$JAR" --output build/dex $(find build/classes -name '*.class')
"$BT/aapt2" link -o build/unsigned.apk -I "$JAR" --manifest AndroidManifest.xml --min-sdk-version 30 --target-sdk-version 34
python3 -c "import zipfile; z=zipfile.ZipFile('build/unsigned.apk','a',zipfile.ZIP_DEFLATED); z.write('build/dex/classes.dex','classes.dex'); z.close()"
"$BT/zipalign" -f -p 4 build/unsigned.apk build/aligned.apk
KS=$HOME/.android/microscope.keystore
[ -f "$KS" ] || keytool -genkeypair -keystore "$KS" -storepass microscope -keypass microscope -alias microscope \
  -keyalg RSA -keysize 2048 -validity 36500 -dname "CN=Microscope" >/dev/null 2>&1
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:microscope --key-pass pass:microscope --out build/microscope.apk build/aligned.apk
ls -la build/microscope.apk
