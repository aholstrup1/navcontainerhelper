param([string] $KeepEvidenceIn)

Describe 'Bounded live PowerShell capture' {
    BeforeAll {
        $runner = Join-Path $PSScriptRoot '..\Invoke-LiveRepro.ps1'
        $root = if ($KeepEvidenceIn) { $KeepEvidenceIn } else { $TestDrive }
        $work = (New-Item -ItemType Directory -Path (Join-Path $TestDrive ([guid]::NewGuid().ToString('N')))).FullName
        $target = Join-Path $work 'target.ps1'
        $probe = Join-Path $work 'probe.ps1'
        @'
param($work)
$name = 'Local\repro-test-' + (Split-Path -Leaf $work)
$event = [Threading.EventWaitHandle]::new($false, 'ManualReset', $name)
try {
    throw [InvalidOperationException]::new('Fixture operation failed; synthetic-private-value', [Exception]::new('Fixture dependency unavailable'))
} catch {
    Write-Error -ErrorRecord $_ -ErrorAction Continue
}
$null = $event.Set()
Start-Sleep -Seconds 120
'@ | Set-Content -LiteralPath $target
        @'
param($work)
$name = 'Local\repro-test-' + (Split-Path -Leaf $work)
$event = $null
if ([Threading.EventWaitHandle]::TryOpenExisting($name, [ref]$event)) {
    try { if ($event.WaitOne(0)) { 'Independent diagnostic marker is signalled' } }
    finally { $event.Dispose() }
}
'@ | Set-Content -LiteralPath $probe
        $options = @{
            TargetScript = $target; ProbeScript = $probe; WorkDirectory = $work; EvidenceRoot = $root
            TargetEvidence = @{ 'first-failure' = 'Fixture operation failed'; 'inner-dependency-error' = 'Fixture dependency unavailable' }
            ProbeEvidence = @{ 'live-marker' = 'Independent diagnostic marker is signalled' }
            Scenario = 'Local synthetic PowerShell fixture: a caught dependency error is followed by a deliberate wait.'
            NextObservation = 'Not fix-ready for BC: no BC operation ran. For a real stall, distinguish a pending dependency from a stalled caller by sampling its wait state during the hang.'
            ProposedTest = 'For the synthetic operation, exercise the dependency-failure path and assert the caller returns that failure within its deadline instead of waiting indefinitely.'
            KnownDifferences = 'Synthetic process and named event, not a BC service.'
            Assumptions = 'None'
            TimeoutSeconds = 4
        }
    }

    It 'retains the first error, inner cause and an independently probed live marker before timeout' {
        $sentinel = Start-Process -FilePath (Get-Command pwsh).Source -ArgumentList '-NoProfile -NonInteractive -Command "Start-Sleep -Seconds 120"' -WindowStyle Hidden -PassThru
        try {
            $report = & $runner @options
            $sentinel.HasExited | Should -BeFalse
        } finally {
            if (!$sentinel.HasExited) { $sentinel.Kill(); $null = $sentinel.WaitForExit(3000) }
            $sentinel.Dispose()
        }
        $text = Get-Content -LiteralPath $report -Raw
        $text | Should -Match '^# Target timed out'
        $text | Should -Match 'Target.inner-dependency-error'
        $text | Should -Match '(?s)observer armed.*Target started.*Target\.first-failure.*Probe\.live-marker.*deadline.*Target exited'
        $text | Should -Match 'all started workers exited'
        $text | Should -Match '(?s)Proposed regression test.*returns that failure within its deadline.*Evidence status: proposed'
        $text.TrimEnd() | Should -Match '## Assumptions\r?\nNone$'
        $files = Get-ChildItem -LiteralPath (Split-Path $report) -File
        ($files | Select-String -SimpleMatch 'synthetic-private-value') | Should -BeNullOrEmpty
        $files.Name | Should -Not -Contain 'control.json'
        foreach ($match in [regex]::Matches($text, 'started \(PID (\d+)\)')) {
            Get-Process -Id ([int]$match.Groups[1].Value) -ErrorAction SilentlyContinue | Should -BeNullOrEmpty
        }
        if ($KeepEvidenceIn) { Write-Host "Retained fixture report: $report" }
    }

    It 'does not launch the target if the initial probe hangs' {
        $hangingProbe = Join-Path $work 'hanging-probe.ps1'
        'Start-Sleep -Seconds 120' | Set-Content -LiteralPath $hangingProbe
        $args2 = $options.Clone()
        $args2.ProbeScript = $hangingProbe
        $args2.EvidenceRoot = (New-Item -ItemType Directory -Path (Join-Path $TestDrive 'blocked')).FullName
        $args2.StartupSeconds = 2
        { & $runner @args2 } | Should -Throw '*target not started*'
        $reports = @(Get-ChildItem -LiteralPath $args2.EvidenceRoot -Filter 'report.md' -Recurse)
        $reports.Count | Should -Be 1
        $text = Get-Content -Raw -LiteralPath $reports[0].FullName
        $text | Should -Match '^# Probe timed out before arming; target not started'
        $text | Should -Not -Match 'Target started \(PID'
        $text | Should -Match 'all started workers exited'
    }
}
