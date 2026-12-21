# Radios and background scans not needed by a Wi-Fi camera (run as root)
svc bluetooth disable
svc nfc disable
svc data disable
settings put secure location_mode 0
settings put global wifi_scan_always_enabled 0
settings put global ble_scan_always_enabled 0
settings put global auto_time 1
for k in location_mode; do echo "location_mode=$(settings get secure location_mode)"; done
echo "wifi_scan_always=$(settings get global wifi_scan_always_enabled) ble_scan=$(settings get global ble_scan_always_enabled)"
dumpsys bluetooth_manager | grep -m1 -E "state:|enabled:"
