<#
.SYNOPSIS
  Secure-Only quick setup script for Smart Home (HTTPS :8443 / MQTTS :8883 / Auth + ACL).
  Automatically detects active Wi-Fi IPv4 (ipconfig-style), updates TLS leaf cert SANs
  without rotating the Root CA (--reuse-ca), configures hardened .env, optionally syncs
  ESP32 src/config.local.h, and copies a 1-paste Mobile Quick Setup link to clipboard.

.EXAMPLE
  .\scripts\setup-secure-demo.ps1
  .\scripts\setup-secure-demo.ps1 status
  .\scripts\setup-secure-demo.ps1 -CopySetup
  .\scripts\setup-secure-demo.ps1 -IncludeHotspot -SyncEsp32 -CopySetup
  .\scripts\setup-secure-demo.ps1 -PickIp -CopySetup
  .\scripts\setup-secure-demo.ps1 -LanIp 192.168.102.160 -CorsOrigins "http://localhost:8081"
  .\scripts\setup-secure-demo.ps1 -RegenCerts
#>
[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet("setup", "status")]
    [string]$Action = "setup",

    [string]$LanIp = "",
    [string[]]$ExtraIps = @(),
    [string]$CorsOrigins = "",
    [switch]$PickIp,
    [switch]$IncludeHotspot,
    [switch]$RegenCerts,
    [switch]$SyncEsp32,
    [switch]$CopySetup,
    [switch]$NoRestart
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$EnvPath = Join-Path $RepoRoot ".env"
$CertsDir = Join-Path $RepoRoot "certs"
$Esp32LocalConfigPath = Join-Path $RepoRoot "src/config.local.h"

function Write-Info([string]$Msg) { Write-Host "[secure-demo] $Msg" -ForegroundColor Cyan }
function Write-Ok([string]$Msg)   { Write-Host "[secure-demo] OK: $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[secure-demo] WARN: $Msg" -ForegroundColor Yellow }
function Write-Err([string]$Msg)  { Write-Host "[secure-demo] ERROR: $Msg" -ForegroundColor Red }

function Test-ValidIpv4([string]$Value) {
    if (-not $Value) { return $false }
    if ($Value -notmatch '^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$') { return $false }
    for ($i = 1; $i -le 4; $i++) {
        if ([int]$Matches[$i] -gt 255) { return $false }
    }
    return $true
}

function New-RandomHex32 {
    $bytes = New-Object byte[] 32
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return ([System.BitConverter]::ToString($bytes) -replace "-", "").ToLowerInvariant()
}

function Read-EnvValues([string]$Path) {
    $active = @{}
    $commented = @{}
    if (-not (Test-Path -LiteralPath $Path)) {
        return @{ Active = $active; Commented = $commented }
    }
    foreach ($line in Get-Content -LiteralPath $Path) {
        if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$') {
            $active[$Matches[1]] = $Matches[2].Trim()
        } elseif ($line -match '^\s*#\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$') {
            $key = $Matches[1]
            $val = $Matches[2].Trim()
            if ($val.Length -gt 0 -and -not $commented.ContainsKey($key)) {
                $commented[$key] = $val
            }
        }
    }
    return @{ Active = $active; Commented = $commented }
}

function Get-PreservedSecret($Parsed, [string]$Key) {
    if ($Parsed.Active.ContainsKey($Key) -and $Parsed.Active[$Key].Length -ge 16) {
        return $Parsed.Active[$Key]
    }
    if ($Parsed.Commented.ContainsKey($Key) -and $Parsed.Commented[$Key].Length -ge 16) {
        return $Parsed.Commented[$Key]
    }
    return (New-RandomHex32)
}

function Get-WifiInterfaceInfo {
    $map = @{}
    try {
        $lines = & netsh wlan show interfaces 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $lines) { return $map }
        $currentName = ""
        $currentState = ""
        $currentSsid = ""
        $currentSignal = ""
        foreach ($line in $lines) {
            if ($line -match '^\s*Name\s*:\s*(.+)$') {
                if ($currentName) {
                    $map[$currentName] = @{ State = $currentState; Ssid = $currentSsid; Signal = $currentSignal }
                }
                $currentName = $Matches[1].Trim()
                $currentState = ""
                $currentSsid = ""
                $currentSignal = ""
            } elseif ($line -match '^\s*State\s*:\s*(.+)$') {
                $currentState = $Matches[1].Trim()
            } elseif ($line -match '^\s*SSID\s*:\s*(.+)$') {
                $currentSsid = $Matches[1].Trim()
            } elseif ($line -match '^\s*Signal\s*:\s*(.+)$') {
                $currentSignal = $Matches[1].Trim()
            }
        }
        if ($currentName) {
            $map[$currentName] = @{ State = $currentState; Ssid = $currentSsid; Signal = $currentSignal }
        }
    } catch { }
    return $map
}

function Get-ActiveNetworkCandidates {
    $wifiMap = Get-WifiInterfaceInfo
    $candidates = @()

    try {
        $configs = Get-NetIPConfiguration -ErrorAction Stop | Where-Object { $_.IPv4Address }
        foreach ($cfg in $configs) {
            $alias = [string]$cfg.InterfaceAlias
            $desc = [string]$cfg.InterfaceDescription
            if ($alias -match 'vEthernet|WSL|Docker|Loopback|Npcap|Tailscale|ZeroTier|Hyper-V' -or
                $desc -match 'Hyper-V|VirtualBox|VMware|TAP-Windows|Wintun|Loopback|WSL') {
                continue
            }

            $gw = if ($cfg.IPv4DefaultGateway) {
                [string](($cfg.IPv4DefaultGateway | Select-Object -First 1).NextHop)
            } else { "" }

            foreach ($addr in $cfg.IPv4Address) {
                $ip = [string]$addr.IPAddress
                if (-not (Test-ValidIpv4 $ip)) { continue }
                if ($ip -like "127.*" -or $ip -like "169.254.*") { continue }

                $wifiMeta = if ($wifiMap.ContainsKey($alias)) { $wifiMap[$alias] } else { $null }
                $ssid = if ($wifiMeta -and $wifiMeta.Ssid) { [string]$wifiMeta.Ssid } else { "" }
                $signal = if ($wifiMeta -and $wifiMeta.Signal) { [string]$wifiMeta.Signal } else { "" }

                $isConnectedWifi = ($wifiMeta -and $wifiMeta.State -match 'connected') -or
                                   ($alias -match 'Wi-Fi|WLAN|Wireless' -and $gw)
                $isHotspot = ($ip -eq "192.168.137.1") -or ($alias -match 'Local Area Connection\*')

                if ($isConnectedWifi -and $gw) {
                    $priority = 1
                    $kind = "Wi-Fi"
                } elseif ($isHotspot) {
                    $priority = 2
                    $kind = "Mobile Hotspot"
                } elseif ($gw) {
                    $priority = 3
                    $kind = "Ethernet/LAN"
                } else {
                    $priority = 4
                    $kind = "Other LAN"
                }

                $candidates += [PSCustomObject]@{
                    Priority = $priority
                    Kind     = $kind
                    Alias    = $alias
                    Ssid     = $ssid
                    Signal   = $signal
                    IPv4     = $ip
                    Gateway  = $gw
                }
            }
        }
    } catch { }

    return @($candidates | Sort-Object Priority, Alias, IPv4)
}

function Show-NetworkTable($Candidates, [string]$SelectedIp = "") {
    $list = @($Candidates)
    if ($list.Count -eq 0) {
        Write-Warn "No active LAN/Wi-Fi IPv4 adapters detected (check Wi-Fi connection)."
        return
    }
    Write-Host ""
    Write-Host "Detected LAN / Wi-Fi IPv4 adapters (ipconfig summary):" -ForegroundColor White
    for ($i = 0; $i -lt $list.Count; $i++) {
        $c = $list[$i]
        $idx = $i + 1
        $ssidLabel = if ($c.Ssid) { " | SSID: $($c.Ssid)" + ($(if ($c.Signal) { " ($($c.Signal))" } else { "" })) } else { "" }
        $gwLabel = if ($c.Gateway) { " | GW: $($c.Gateway)" } else { "" }
        $mark = if ($SelectedIp -and $c.IPv4 -eq $SelectedIp) { "  <-- SELECTED" } else { "" }
        $color = if ($mark) { "Green" } else { "Gray" }
        Write-Host ("  [{0}] {1,-14} | {2,-12} | {3,-15}{4}{5}{6}" -f $idx, $c.Kind, $c.Alias, $c.IPv4, $ssidLabel, $gwLabel, $mark) -ForegroundColor $color
    }
}

function Select-TargetNetwork($Candidates, [string]$OverrideIp, [bool]$AllowPick) {
    $list = @($Candidates)
    if ($OverrideIp) {
        if (-not (Test-ValidIpv4 $OverrideIp)) {
            throw "-LanIp '$OverrideIp' is not a valid IPv4 address."
        }
        $match = $list | Where-Object { $_.IPv4 -eq $OverrideIp } | Select-Object -First 1
        if ($match) { return $match }
        return [PSCustomObject]@{
            Priority = 0
            Kind     = "Manual (-LanIp)"
            Alias    = "Manual"
            Ssid     = ""
            Signal   = ""
            IPv4     = $OverrideIp
            Gateway  = ""
        }
    }

    if ($list.Count -eq 0) { return $null }

    if ($AllowPick -and $list.Count -gt 1) {
        Show-NetworkTable -Candidates $list -SelectedIp $list[0].IPv4
        $choice = Read-Host "Select adapter [1-$($list.Count)] (Enter for 1)"
        if ([string]::IsNullOrWhiteSpace($choice)) { return $list[0] }
        $parsedIdx = 0
        if ([int]::TryParse($choice.Trim(), [ref]$parsedIdx) -and $parsedIdx -ge 1 -and $parsedIdx -le $list.Count) {
            return $list[$parsedIdx - 1]
        }
        Write-Warn "Invalid selection '$choice'; defaulting to [1] $($list[0].IPv4)."
    }

    return $list[0]
}

function Test-CertsPresent {
    $required = @("ca.crt", "ca.key", "broker.crt", "broker.key", "server.crt", "server.key")
    foreach ($name in $required) {
        $p = Join-Path $CertsDir $name
        if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return $false }
        if ((Get-Item -LiteralPath $p).Length -eq 0) { return $false }
    }
    return $true
}

function Get-CertSanIps([string]$CertPath) {
    $ips = @()
    if (-not (Test-Path -LiteralPath $CertPath -PathType Leaf)) { return $ips }
    try {
        $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 $CertPath
        try {
            $sanExt = $cert.Extensions | Where-Object { $_.Oid.Value -eq "2.5.29.17" } | Select-Object -First 1
            if ($sanExt) {
                $formatted = $sanExt.Format($false)
                foreach ($m in [regex]::Matches($formatted, '\b(?:\d{1,3}\.){3}\d{1,3}\b')) {
                    if ($ips -notcontains $m.Value) { $ips += $m.Value }
                }
            }
        } finally {
            $cert.Dispose()
        }
    } catch { }
    return $ips
}

function Get-CaShortFingerprint([string]$CaPath) {
    if (-not (Test-Path -LiteralPath $CaPath -PathType Leaf)) { return "" }
    try {
        $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 $CaPath
        try {
            $sha256 = [System.Security.Cryptography.SHA256]::Create()
            try {
                $hashBytes = $sha256.ComputeHash($cert.RawData)
                $hex = ([System.BitConverter]::ToString($hashBytes) -replace "-", "").ToUpperInvariant()
                return $hex.Substring(0, 16)
            } finally { $sha256.Dispose() }
        } finally { $cert.Dispose() }
    } catch { }
    return ""
}

function Build-SanIpList([string]$PrimaryIp, $Candidates, [string[]]$UserExtraIps, [bool]$ForceHotspot) {
    $list = New-Object System.Collections.Generic.List[string]
    $addUnique = {
        param([string]$ip)
        if (-not $ip) { return }
        if (-not (Test-ValidIpv4 $ip)) { throw "Extra IP '$ip' is not a valid IPv4 address." }
        if ($ip -ne "127.0.0.1" -and -not $list.Contains($ip)) { [void]$list.Add($ip) }
    }

    & $addUnique $PrimaryIp
    foreach ($c in @($Candidates)) {
        if ($c.Kind -eq "Mobile Hotspot") { & $addUnique $c.IPv4 }
    }
    if ($ForceHotspot) { & $addUnique "192.168.137.1" }
    foreach ($raw in @($UserExtraIps)) {
        foreach ($piece in ($raw -split ',')) {
            $trimmed = $piece.Trim()
            if ($trimmed) { & $addUnique $trimmed }
        }
    }
    return @($list.ToArray())
}

function Ensure-Certs([string[]]$RequiredSanIps, [bool]$ForceRegen) {
    if (Test-Path -LiteralPath $CertsDir) {
        Get-ChildItem -LiteralPath $CertsDir | Where-Object { $_.PSIsContainer } | ForEach-Object {
            Remove-Item -LiteralPath $_.FullName -Recurse -Force
            Write-Warn "Removed Docker directory placeholder: certs/$($_.Name)"
        }
    }

    $present = Test-CertsPresent
    $reqIps = @($RequiredSanIps)
    $sanCsv = ($reqIps -join ",")

    if (-not $ForceRegen -and $present) {
        $serverSans = @(Get-CertSanIps (Join-Path $CertsDir "server.crt"))
        $brokerSans = @(Get-CertSanIps (Join-Path $CertsDir "broker.crt"))
        $missing = @()
        foreach ($ip in $reqIps) {
            if (($serverSans -notcontains $ip) -or ($brokerSans -notcontains $ip)) {
                $missing += $ip
            }
        }
        if ($missing.Count -eq 0) {
            Write-Ok ("TLS certificates already cover SAN IPs [" + ($reqIps -join ", ") + "] (zero cert churn).")
            return
        }
        Write-Info ("Wi-Fi/LAN IP changed (missing from cert SANs: " + ($missing -join ", ") + "). Re-signing leaf certs with --reuse-ca (ca.crt stays trusted)...")
        Push-Location $RepoRoot
        try {
            & bash scripts/gen-certs.sh --reuse-ca $sanCsv
            if ($LASTEXITCODE -ne 0) { throw "scripts/gen-certs.sh --reuse-ca failed ($LASTEXITCODE)" }
        } finally { Pop-Location }
        Write-Ok ("Leaf certs updated for [" + ($reqIps -join ", ") + "] under existing ca.crt.")
        return
    }

    if ($ForceRegen) {
        Write-Warn "Regenerating FULL PKI (including new Root CA). Re-distribute certs/ca.crt to phones & ESP32 afterwards."
    } else {
        Write-Info ("Generating local PKI certificates via scripts/gen-certs.sh" + ($(if ($sanCsv) { " (SAN IPs: $sanCsv)" } else { "" })))
    }

    Push-Location $RepoRoot
    try {
        if ($sanCsv) { & bash scripts/gen-certs.sh $sanCsv } else { & bash scripts/gen-certs.sh }
        if ($LASTEXITCODE -ne 0) { throw "scripts/gen-certs.sh failed ($LASTEXITCODE)" }
    } finally { Pop-Location }

    if (-not (Test-CertsPresent)) {
        throw "Certificate files are still missing under certs/ after gen-certs.sh."
    }
    Write-Ok "Fresh PKI certificates ready under certs/."
}

function Write-TextUtf8Lf([string]$Path, [string]$Content) {
    $lf = $Content.Replace("`r`n", "`n")
    $utf8NoBom = New-Object System.Text.UTF8Encoding $false
    [System.IO.File]::WriteAllText($Path, $lf, $utf8NoBom)
}

function Escape-CString([string]$Val) {
    return ($Val -replace '\\', '\\\\' -replace '"', '\"')
}

function Read-ExistingCDefines([string]$Path) {
    $defs = @{}
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $defs }
    foreach ($line in Get-Content -LiteralPath $Path) {
        if ($line -match '^\s*#define\s+(LOCAL_WIFI_SSID|LOCAL_WIFI_PASSWORD|LOCAL_RFID_ALLOWED_UID|LOCAL_OTA_HOSTNAME|LOCAL_OTA_PASSWORD)\s+"([^"]*)"') {
            $defs[$Matches[1]] = $Matches[2]
        }
    }
    return $defs
}

function Format-CaPemMacro([string]$CaCertPath) {
    $lines = @(Get-Content -LiteralPath $CaCertPath | Where-Object { $_.Trim().Length -gt 0 })
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.AppendLine('#define SMARTHOME_CA_PEM \')
    for ($i = 0; $i -lt $lines.Count; $i++) {
        $escaped = Escape-CString $lines[$i].Trim()
        if ($i -lt ($lines.Count - 1)) {
            [void]$sb.AppendLine("    `"$escaped\n`" \")
        } else {
            [void]$sb.AppendLine("    `"$escaped\n`"")
        }
    }
    return $sb.ToString().TrimEnd()
}

function Sync-Esp32ConfigLocal([string]$BrokerIp, [string]$DetectedSsid, [string]$Esp32Password) {
    $existing = Read-ExistingCDefines $Esp32LocalConfigPath
    $wifiSsid = if ($existing.ContainsKey("LOCAL_WIFI_SSID") -and $existing["LOCAL_WIFI_SSID"] -and $existing["LOCAL_WIFI_SSID"] -ne "YOUR_WIFI_SSID") {
        $existing["LOCAL_WIFI_SSID"]
    } elseif ($DetectedSsid) { $DetectedSsid } else { "YOUR_WIFI_SSID" }
    $wifiPwd = if ($existing.ContainsKey("LOCAL_WIFI_PASSWORD")) { $existing["LOCAL_WIFI_PASSWORD"] } else { "YOUR_WIFI_PASSWORD" }

    $optionalLines = New-Object System.Text.StringBuilder
    if ($existing.ContainsKey("LOCAL_RFID_ALLOWED_UID")) {
        [void]$optionalLines.AppendLine("#define LOCAL_RFID_ALLOWED_UID `"$($existing['LOCAL_RFID_ALLOWED_UID'])`"")
    } else { [void]$optionalLines.AppendLine('// #define LOCAL_RFID_ALLOWED_UID "C44E0307"') }
    if ($existing.ContainsKey("LOCAL_OTA_HOSTNAME")) {
        [void]$optionalLines.AppendLine("#define LOCAL_OTA_HOSTNAME `"$($existing['LOCAL_OTA_HOSTNAME'])`"")
    } else { [void]$optionalLines.AppendLine('// #define LOCAL_OTA_HOSTNAME "esp32-smarthome-core"') }
    if ($existing.ContainsKey("LOCAL_OTA_PASSWORD")) {
        [void]$optionalLines.AppendLine("#define LOCAL_OTA_PASSWORD `"$($existing['LOCAL_OTA_PASSWORD'])`"")
    } else { [void]$optionalLines.AppendLine('// #define LOCAL_OTA_PASSWORD ""') }

    $caPath = Join-Path $CertsDir "ca.crt"
    if (-not (Test-Path -LiteralPath $caPath -PathType Leaf)) {
        throw "Cannot sync ESP32 config: certs/ca.crt not found."
    }
    $caMacro = Format-CaPemMacro $caPath

    $content = @"
#ifndef CONFIG_LOCAL_H
#define CONFIG_LOCAL_H

// Auto-synced by scripts/setup-secure-demo.ps1 (Hardened MQTTS :8883)
// This file is gitignored -- never commit credentials or private network config.

#define LOCAL_WIFI_SSID "$(Escape-CString $wifiSsid)"
#define LOCAL_WIFI_PASSWORD "$(Escape-CString $wifiPwd)"
#define LOCAL_MQTT_BROKER "$(Escape-CString $BrokerIp)"
#define LOCAL_MQTT_PORT 8883
#define LOCAL_MQTT_USERNAME "esp32"
#define LOCAL_MQTT_PASSWORD "$(Escape-CString $Esp32Password)"

$($optionalLines.ToString().TrimEnd())

$caMacro

#endif // CONFIG_LOCAL_H
"@

    Write-TextUtf8Lf $Esp32LocalConfigPath $content
    Write-Ok "Synced src/config.local.h (broker=${BrokerIp}:8883, Wi-Fi SSID='$wifiSsid')."
    if ($wifiPwd -eq "YOUR_WIFI_PASSWORD" -or $wifiSsid -eq "YOUR_WIFI_SSID") {
        Write-Warn "Action needed once: fill LOCAL_WIFI_SSID / LOCAL_WIFI_PASSWORD in src/config.local.h before flashing ESP32."
    }
}

function Copy-MobileSetupPayload([string]$TargetHost, [string]$Token) {
    $url = "https://${TargetHost}:8443"
    $payload = "smarthome://setup?url=$([System.Uri]::EscapeDataString($url))&token=$([System.Uri]::EscapeDataString($Token))"
    try {
        Set-Clipboard -Value $payload
        Write-Ok "Copied 1-paste Mobile Quick Setup link to clipboard: $url [token=$($Token.Length) chars, hidden]."
        Write-Info "Open Mobile App -> Settings -> Quick Paste Setup -> Paste & Apply -> Save & Connect."
    } catch {
        Write-Warn "Could not access Windows clipboard: $($_.Exception.Message)"
    }
}

function Test-FirewallPreflight([string]$InterfaceAlias) {
    try {
        $netProfile = if ($InterfaceAlias -and $InterfaceAlias -ne "Manual") {
            Get-NetConnectionProfile -InterfaceAlias $InterfaceAlias -ErrorAction SilentlyContinue | Select-Object -First 1
        } else { $null }
        $cat = if ($netProfile) { [string]$netProfile.NetworkCategory } else { "" }

        $rules = Get-NetFirewallRule -Direction Inbound -Enabled True -Action Allow -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -match 'Docker Desktop Backend|SmartHome|8443|8883' }
        if (-not $rules) {
            Write-Warn "No inbound Windows Firewall Allow rule found for Docker/8443/8883. If phones/ESP32 time out, run in Admin PowerShell:"
            Write-Host "  New-NetFirewallRule -DisplayName 'SmartHome Demo 8443/8883' -Direction Inbound -Protocol TCP -LocalPort 8443,8883 -Action Allow" -ForegroundColor DarkYellow
        } elseif ($cat -eq "Public") {
            $hasPublicRule = $rules | Where-Object { ($_.Profile -band 4) -ne 0 -or $_.Profile -eq "Any" -or "$($_.Profile)" -match "Public|Any" }
            if (-not $hasPublicRule) {
                Write-Warn "Wi-Fi '$InterfaceAlias' is on a Public firewall profile without a Public inbound rule for Docker/8443/8883."
            }
        }
    } catch { }
}

function Show-Status {
    $parsed = Read-EnvValues $EnvPath
    $hasToken = $parsed.Active.ContainsKey("SERVER_AUTH_TOKEN") -and $parsed.Active["SERVER_AUTH_TOKEN"].Length -gt 0
    $certsOk = Test-CertsPresent
    $candidates = @(Get-ActiveNetworkCandidates)
    $primaryIp = if ($candidates.Count -gt 0) { $candidates[0].IPv4 } else { "" }
    $serverSans = @(Get-CertSanIps (Join-Path $CertsDir "server.crt"))
    $caFp = Get-CaShortFingerprint (Join-Path $CertsDir "ca.crt")
    $sanMatchesWifi = ($primaryIp -and ($serverSans -contains $primaryIp))

    Write-Host ""
    Write-Host "=== Smart Home Secure Mode Status (HTTPS :8443 / MQTTS :8883) ===" -ForegroundColor White
    Write-Host "API Token     : $(if ($hasToken) { 'ENABLED (' + $parsed.Active['SERVER_AUTH_TOKEN'].Length + ' chars)' } else { 'NOT CONFIGURED (run setup-secure-demo.ps1)' })"
    if ($certsOk) {
        $sanStatus = if ($sanMatchesWifi) { "MATCHES current Wi-Fi $primaryIp" } elseif ($primaryIp) { "STALE for Wi-Fi $primaryIp (run setup-secure-demo.ps1 to auto-sign with --reuse-ca)" } else { "READY" }
        Write-Host "TLS Certs     : $sanStatus | SAN IPs: [$($serverSans -join ', ')] | CA SHA256: $caFp..."
    } else {
        Write-Host "TLS Certs     : MISSING (run setup-secure-demo.ps1 to generate)"
    }
    Write-Host "ESP32 Config  : $(if (Test-Path -LiteralPath $Esp32LocalConfigPath) { 'PRESENT (src/config.local.h)' } else { 'NOT CREATED (pass -SyncEsp32 to generate)' })"
    Show-NetworkTable -Candidates $candidates -SelectedIp $primaryIp
    Write-Host ""

    Push-Location $RepoRoot
    try { & docker compose ps } finally { Pop-Location }
}

if ($Action -eq "status") {
    Show-Status
    exit 0
}

$candidates = @(Get-ActiveNetworkCandidates)
$selectedNet = Select-TargetNetwork -Candidates $candidates -OverrideIp $LanIp -AllowPick ([bool]$PickIp)
$targetIp = if ($selectedNet) { [string]$selectedNet.IPv4 } else { "" }
$targetSsid = if ($selectedNet) { [string]$selectedNet.Ssid } else { "" }
$targetAlias = if ($selectedNet) { [string]$selectedNet.Alias } else { "" }

Show-NetworkTable -Candidates $candidates -SelectedIp $targetIp

$parsed = Read-EnvValues $EnvPath
$esp32Pwd   = Get-PreservedSecret $parsed "EMQX_ESP32_PASSWORD"
$serverPwd  = Get-PreservedSecret $parsed "EMQX_SERVER_PASSWORD"
$emqxCookie = Get-PreservedSecret $parsed "EMQX_NODE__COOKIE"
$apiToken   = Get-PreservedSecret $parsed "SERVER_AUTH_TOKEN"

$corsForDemo = $CorsOrigins
if (-not $corsForDemo -and $parsed.Active.ContainsKey("CORS_ALLOWED_ORIGINS") -and $parsed.Active["CORS_ALLOWED_ORIGINS"] -ne "*") {
    $corsForDemo = $parsed.Active["CORS_ALLOWED_ORIGINS"]
}

Write-Info "Configuring Secure-Only stack (HTTPS :8443, MQTTS :8883, Auth + ACL)..."
$sanIps = Build-SanIpList -PrimaryIp $targetIp -Candidates $candidates -UserExtraIps $ExtraIps -ForceHotspot ([bool]$IncludeHotspot)
Ensure-Certs -RequiredSanIps $sanIps -ForceRegen ([bool]$RegenCerts)

$envContent = @"
# =============================================================================
# Smart Home -- SECURE MODE (Hardened HTTPS :8443 / MQTTS :8883 / Auth + ACL)
# Generated by scripts/setup-secure-demo.ps1
# =============================================================================

EMQX_ESP32_PASSWORD=$esp32Pwd
EMQX_SERVER_PASSWORD=$serverPwd
EMQX_NODE__COOKIE=$emqxCookie
SERVER_AUTH_TOKEN=$apiToken
MQTT_PASSWORD=

EMQX_SECURITY_PROFILE=hardened
EMQX_AUTH_ENABLED=true
EMQX_TLS_ENABLED=true
SERVER_SECURITY_PROFILE=hardened
MQTT_PORT=8883
MQTT_TLS_CA=/run/certs/ca.crt
WEB_TLS_CERT=/run/certs/server.crt
WEB_TLS_KEY=/run/certs/server.key
WEB_PUBLISH_PORT=8443
CORS_ALLOWED_ORIGINS=$corsForDemo
"@
Write-TextUtf8Lf $EnvPath $envContent
Write-Ok "Updated .env for Secure-Only hardened mode (secrets configured, never printed)."

if ($SyncEsp32) {
    if (-not $targetIp) {
        Write-Warn "Cannot run -SyncEsp32: no LAN/Wi-Fi IPv4 detected (pass -LanIp <ip>)."
    } else {
        Sync-Esp32ConfigLocal -BrokerIp $targetIp -DetectedSsid $targetSsid -Esp32Password $esp32Pwd
    }
}

Test-FirewallPreflight -InterfaceAlias $targetAlias

if (-not $NoRestart) {
    Write-Info "Starting Docker Compose stack in Secure-Only mode..."
    Push-Location $RepoRoot
    try {
        & docker compose up -d --force-recreate
        if ($LASTEXITCODE -ne 0) { throw "docker compose up failed ($LASTEXITCODE)" }
    } finally { Pop-Location }

    Start-Sleep -Seconds 4
    $caPath = Join-Path $CertsDir "ca.crt"
    $probeHost = if ($targetIp) { $targetIp } else { "localhost" }
    $health = & curl.exe -sS --max-time 5 --ssl-no-revoke --cacert $caPath "https://${probeHost}:8443/api/health" 2>$null
    $unauthStatus = & curl.exe -sS -o NUL -w "%{http_code}" --max-time 5 --ssl-no-revoke --cacert $caPath "https://${probeHost}:8443/api/logs" 2>$null
    Write-Ok "Live check (https://${probeHost}:8443) -> /api/health: $health | /api/logs (no token): HTTP $unauthStatus (expected 401)"
}

$displayIp = if ($targetIp) { $targetIp } else { "localhost" }
$caFp = Get-CaShortFingerprint (Join-Path $CertsDir "ca.crt")
if ($CopySetup) {
    Copy-MobileSetupPayload -TargetHost $displayIp -Token $apiToken
}

Write-Host ""
Write-Host "=== SMART HOME SECURE DEMO READINESS CARD ===" -ForegroundColor Green
Write-Host ("  Wi-Fi / LAN   : {0}{1}" -f $displayIp, ($(if ($targetSsid) { " (SSID: $targetSsid)" } else { "" })))
Write-Host ("  Cert SAN IPs  : [{0}] | Root CA SHA256: {1}..." -f ($sanIps -join ", "), $caFp)
Write-Host "  Web Dashboard : https://${displayIp}:8443  (trust certs/ca.crt once)"
Write-Host "  Mobile App    : ${displayIp}:8443 (HTTPS) -- run with -CopySetup for 1-paste setup link"
Write-Host "  ESP32 Broker  : ${displayIp}:8883 (MQTTS, user=esp32) -- run with -SyncEsp32 then: pio run -e wt32-eth01-secure -t upload"
Write-Host ""
