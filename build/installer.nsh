; -----------------------------------------------------------------------------
;  VoiceCTRL — script NSIS personnalisé (hooks electron-builder)
;
;  Ce qu'on fait en plus du wizard standard d'electron-builder :
;    1. Tue toute instance de VoiceCTRL.exe encore lancée → évite les EBUSY
;    2. Ajoute une règle pare-feu pour le port local 5174 (127.0.0.1)
;    3. Démarre VoiceCTRL automatiquement avec Windows (HKCU\...\Run)
;    4. Tout est nettoyé proprement lors de la désinstallation
;
;  Toutes les autres pages (welcome / license / dir / progress / finish + run app)
;  sont fournies par electron-builder en lisant la section `nsis` du package.json.
; -----------------------------------------------------------------------------

!macro customInit
  ; S'assure qu'aucune instance ne tourne avant de remplacer les binaires.
  nsExec::Exec 'taskkill /IM "${PRODUCT_FILENAME}.exe" /F /T'
  Pop $0
  Sleep 400
!macroend

!macro customUnInit
  nsExec::Exec 'taskkill /IM "${PRODUCT_FILENAME}.exe" /F /T'
  Pop $0
  Sleep 400
!macroend

!macro customInstall
  ; Pare-feu Windows : autorise l'app à écouter sur 127.0.0.1:5174.
  nsExec::Exec 'netsh advfirewall firewall delete rule name="VoiceCTRL"'
  Pop $0
  nsExec::Exec 'netsh advfirewall firewall add rule name="VoiceCTRL" dir=in action=allow program="$INSTDIR\${PRODUCT_FILENAME}.exe" enable=yes profile=private,domain'
  Pop $0

  ; Démarrage automatique avec Windows (l'utilisateur peut désactiver via le tray).
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "VoiceCTRL" '"$INSTDIR\${PRODUCT_FILENAME}.exe"'
!macroend

!macro customUnInstall
  nsExec::Exec 'netsh advfirewall firewall delete rule name="VoiceCTRL"'
  Pop $0
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "VoiceCTRL"
!macroend
