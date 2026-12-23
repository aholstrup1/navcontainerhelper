<#
.SYNOPSIS
Observe one blocking PowerShell operation without retaining raw output.
.DESCRIPTION
Run the controller in pwsh 7 on Windows. TargetScript runs once; ProbeScript
is a repeatable, read-only snapshot, called before the target and while it runs.
Each takes the run-owned WorkDirectory as its single argument in a fresh worker
process (the probe process is reused). Do not launch detached children. Set the
target's intended error preferences in its script; throw on fatal native errors.
Evidence maps are safe report labels => literal substrings. Only the first
match per label per worker is retained. All report text supplied by the caller
must already be sanitized. EvidenceRoot must be a private, persistent directory.
#>
[CmdletBinding(DefaultParameterSetName='Observe')]
param(
    [Parameter(Mandatory, ParameterSetName='Observe')][string] $TargetScript,
    [Parameter(Mandatory, ParameterSetName='Observe')][string] $ProbeScript,
    [Parameter(Mandatory, ParameterSetName='Observe')][string] $WorkDirectory,
    [Parameter(Mandatory, ParameterSetName='Observe')][string] $EvidenceRoot,
    [Parameter(Mandatory, ParameterSetName='Observe')][hashtable] $TargetEvidence,
    [Parameter(Mandatory, ParameterSetName='Observe')][hashtable] $ProbeEvidence,
    [Parameter(Mandatory, ParameterSetName='Observe')][string] $Scenario,
    [Parameter(Mandatory, ParameterSetName='Observe')][string] $NextObservation,
    [Parameter(Mandatory, ParameterSetName='Observe')][string] $ProposedTest,
    [Parameter(ParameterSetName='Observe')][ValidateRange(1,3600)][int] $TimeoutSeconds = 3600,
    [Parameter(ParameterSetName='Observe')][ValidateRange(1,120)][int] $StartupSeconds = 15,
    [Parameter(ParameterSetName='Observe')][string] $Shell = 'pwsh',
    [Parameter(ParameterSetName='Observe')][string] $KnownDifferences = 'None',
    [Parameter(ParameterSetName='Observe')][string] $Assumptions = 'None',
    [Parameter(Mandatory, ParameterSetName='Worker')][ValidateSet('Target','Probe')][string] $Role,
    [Parameter(Mandatory, ParameterSetName='Worker')][string] $ControlFile
)

$ErrorActionPreference = 'Stop'
if ($PSCmdlet.ParameterSetName -eq 'Worker') {
    $cfg = Get-Content -Raw -LiteralPath $ControlFile | ConvertFrom-Json
    $outDir = Split-Path -Parent $ControlFile
    $seen = @{}
    function Save-Matches($record) {
        $text = [string]$record
        if ($record -is [Management.Automation.ErrorRecord]) {
            $text += "`n$($record.ScriptStackTrace)"
            for ($ex = $record.Exception; $ex; $ex = $ex.InnerException) { $text += "`n$($ex.Message)" }
        }
        foreach ($rule in $cfg.$Role.Evidence.psobject.Properties) {
            if (!$seen.ContainsKey($rule.Name) -and $text.IndexOf($rule.Value, [StringComparison]::Ordinal) -ge 0) {
                $file = Join-Path $outDir "$Role.$($rule.Name).utc"
                [IO.File]::WriteAllText("$file.tmp", [DateTime]::UtcNow.ToString('o'))
                [IO.File]::Move("$file.tmp", $file)
                $seen[$rule.Name] = $true
            }
        }
    }
    try {
        do {
            & {
                if ($Role -eq 'Target') { $ErrorActionPreference = 'Continue' }
                & $cfg.$Role.Script $cfg.WorkDirectory
            } *>&1 | ForEach-Object { Save-Matches $_ }
            if ($Role -eq 'Target') { break }
            if (!(Test-Path -LiteralPath "$outDir\probe.ready")) {
                [IO.File]::WriteAllText("$outDir\probe.ready", '')
            }
            Start-Sleep -Milliseconds 150
        } while ($true)
    } catch {
        Save-Matches $_
        exit 1
    }
    exit 0
}

if ($PSVersionTable.PSVersion.Major -lt 7 -or !$IsWindows) { throw 'Run this controller in pwsh 7 on Windows.' }
foreach ($dir in $WorkDirectory,$EvidenceRoot) {
    if (!(Test-Path -LiteralPath $dir -PathType Container)) { throw "Expected an existing directory: $dir" }
}
$config = @{ WorkDirectory = (Get-Item -LiteralPath $WorkDirectory).FullName }
foreach ($name in 'Target','Probe') {
    $rules = Get-Variable -ValueOnly -Name "${name}Evidence"
    if (!$rules.Count -or $rules.Count -gt 32) { throw "Specify 1-32 safe evidence labels for $name." }
    foreach ($key in $rules.Keys) {
        if ($key -cnotmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$' -or
            $rules[$key] -isnot [string] -or !$rules[$key].Length) { throw "Invalid $name evidence rule." }
    }
    $scriptFile = Get-Item -LiteralPath (Get-Variable -ValueOnly -Name "${name}Script")
    if ($scriptFile.Extension -ne '.ps1') { throw "Expected a .ps1 file for $name." }
    $config[$name] = @{ Script = $scriptFile.FullName; Evidence = $rules }
}
$exe = (Get-Command $Shell -CommandType Application | Select-Object -First 1).Source
$outDir = (New-Item -ItemType Directory -Path (Join-Path $EvidenceRoot ("repro-" + [guid]::NewGuid().ToString('N')))).FullName
$control = Join-Path $outDir 'control.json'
$workers = @{}
$timeline = [Collections.Generic.List[string]]::new()
function Add-Event($message) { $timeline.Add("$([DateTime]::UtcNow.ToString('o')) $message") }
function Start-Worker($name) {
    $info = [Diagnostics.ProcessStartInfo]::new($exe)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($arg in '-NoLogo','-NoProfile','-NonInteractive','-File',$PSCommandPath,'-Role',$name,'-ControlFile',$control) {
        $info.ArgumentList.Add($arg)
    }
    $p = [Diagnostics.Process]::Start($info)
    $workers[$name] = $p
    # Drain native output without logging it or letting a full pipe stall a worker.
    $null = $p.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
    $null = $p.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    Add-Event "$name started (PID $($p.Id))"
}

$status = 'Observer setup failed'
$cleanup = [Collections.Generic.List[string]]::new()
try {
    $config | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $control -Encoding utf8BOM
    Start-Worker Probe
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath "$outDir\probe.ready")) {
        if ($workers.Probe.HasExited) { $status = "Probe failed before arming (exit $($workers.Probe.ExitCode))"; throw $status }
        if ($clock.Elapsed.TotalSeconds -ge $StartupSeconds) { $status = 'Probe timed out before arming; target not started'; throw $status }
        Start-Sleep -Milliseconds 50
    }
    Add-Event 'Initial diagnostic snapshot complete; observer armed'
    Start-Worker Target
    $clock.Restart()
    while (!$workers.Target.HasExited) {
        if ($workers.Probe.HasExited) { $status = "Probe exited during observation (exit $($workers.Probe.ExitCode))"; throw $status }
        if ($clock.Elapsed.TotalSeconds -ge $TimeoutSeconds) {
            $status = 'Target timed out'
            Add-Event "Target still running at ${TimeoutSeconds}s deadline"
            break
        }
        Start-Sleep -Milliseconds 50
    }
    if ($status -ne 'Target timed out') {
        $status = if ($workers.Target.ExitCode -eq 0) { 'Target completed' } else { "Target failed (exit $($workers.Target.ExitCode))" }
        Add-Event $status
    }
} finally {
    foreach ($name in 'Target','Probe') {
        $p = $workers[$name]
        if (!$p) { continue }
        try {
            if (!$p.HasExited) { $p.Kill($true) }
            if (!$p.WaitForExit(3000)) { throw 'Worker did not exit' }
            Add-Event "$name exited (PID $($p.Id))"
        } catch {
            if (!$p.HasExited) { $cleanup.Add("$name PID $($p.Id): exit not confirmed") }
        } finally { $p.Dispose() }
    }
    foreach ($name in 'control.json','probe.ready') {
        $file = Join-Path $outDir $name
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
    }
    foreach ($file in Get-ChildItem -LiteralPath $outDir -Filter '*.utc' -File) {
        $timeline.Add("$([IO.File]::ReadAllText($file.FullName)) $($file.BaseName)")
    }
    $report = Join-Path $outDir 'report.md'
    @(
        "# $status"
        $Scenario
        ''
        '## Observations (UTC)'
        $timeline | Sort-Object | ForEach-Object { "- $_" }
        ''
        "Worker cleanup: $(if ($cleanup.Count) { $cleanup -join '; ' } else { 'all started workers exited' })."
        if (!(Get-ChildItem -LiteralPath $outDir -Filter 'Probe.*.utc' -File)) { 'Probe evidence: no allowlisted diagnostic matched.' }
        "Known differences: $KnownDifferences"
        ''
        '## Next step'
        'Timeout or matched text alone does not establish a cause or fix readiness.'
        $NextObservation
        ''
        '## Proposed regression test'
        $ProposedTest
        'Evidence status: proposed; this capture does not demonstrate a failing test on the target revision.'
        ''
        '## Assumptions'
        $Assumptions
    ) | Set-Content -LiteralPath $report -Encoding utf8
    Write-Output $report
    if ($cleanup.Count) { throw "Worker cleanup incomplete. See $report" }
}
