$o = Get-CimInstance Win32_OperatingSystem
"freeGB=$([math]::Round($o.FreePhysicalMemory/1MB,1)) totalGB=$([math]::Round($o.TotalVisibleMemorySize/1MB,1))"
"cpu%=$((Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average)"
Get-Process | Sort-Object WS -Descending | Select-Object -First 6 | ForEach-Object { "$($_.Name) $([math]::Round($_.WS/1GB,1))GB" }
