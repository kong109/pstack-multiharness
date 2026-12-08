$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'wsl.exe -d Ubuntu --exec /bin/sleep infinity' }
"create rc={0} pid={1}" -f $r.ReturnValue, $r.ProcessId
Start-Sleep -Seconds 12
wsl -l -v
Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'wsl.exe' -and $_.CommandLine -match 'Ubuntu' } | ForEach-Object { "PROC {0} {1}" -f $_.ProcessId, $_.CommandLine }
