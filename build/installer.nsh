; Remove the "start at login" entry when the app is uninstalled.
!macro customUnInstall
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "com.downloadsorter.app"
!macroend
