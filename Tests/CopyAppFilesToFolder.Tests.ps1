BeforeAll {
    $repoRoot = Split-Path -Parent $PSScriptRoot
    $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile(
        (Join-Path $repoRoot 'HelperFunctions.ps1'), [ref]$null, [ref]$parseErrors)
    if ($parseErrors) { throw ($parseErrors | Out-String) }
    $ast.FindAll({
        param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -in @('CopyAppFilesToFolder', 'Get-AppFileList')
    }, $false) | ForEach-Object {
        . ([scriptblock]::Create($_.Extent.Text))
    }

    function Write-DevOpsWarning {
        param([string] $Message)
        $script:appWarnings.Add($Message)
    }

    $script:missing = Join-Path $TestDrive 'missing\Example Publisher, LLC_Demo_1.0.0.0.app'
    $existing = Join-Path $TestDrive 'Example Publisher, LLC_Demo_1.0.0.0.app'
    $other = Join-Path $TestDrive 'Other_Demo_1.0.0.0.app'
    Set-Content -Path $existing -Value 'synthetic comma app'
    Set-Content -Path $other -Value 'synthetic other app'

    function Get-AppParameterNormalization {
        param([string] $source, [string] $parameter)
        $parseErrors = $null
        $ast = [System.Management.Automation.Language.Parser]::ParseFile(
            (Join-Path $repoRoot "AppHandling\$source.ps1"), [ref]$null, [ref]$parseErrors)
        if ($parseErrors) { throw ($parseErrors | Out-String) }
        # Run the actual parameter-normalization statement, not the container pipeline.
        $statement = $ast.Find({
            param($node)
            $node -is [System.Management.Automation.Language.IfStatementAst] -and
            $node.Clauses[0].Item1.Extent.Text -match "^\`$$parameter\s+-is\s+\[String\]$"
        }, $true)
        if (!$statement) { throw "Normalization not found for $source -$parameter" }
        [scriptblock]::Create($statement.Extent.Text)
    }
}

Describe 'CopyAppFilesToFolder comma handling' {
    BeforeEach {
        $script:appWarnings = [System.Collections.Generic.List[string]]::new()
        $script:destination = Join-Path $TestDrive ([guid]::NewGuid().ToString())
    }

    It 'warns once with the complete missing comma-containing string path' {
        $result = @(CopyAppFilesToFolder -appFiles $missing -folder $destination)
        $appWarnings.Count | Should -Be 1
        $appWarnings[0] | Should -Be "File not found: $missing"
        $result.Count | Should -Be 0
    }

    It 'preserves an explicit array containing a missing comma-containing path' {
        $result = @(CopyAppFilesToFolder -appFiles @($missing, $other) -folder $destination)
        $appWarnings.Count | Should -Be 1
        $appWarnings[0] | Should -Be "File not found: $missing"
        $result.Count | Should -Be 1
        Get-Content -LiteralPath $result[0] | Should -Be 'synthetic other app'
    }

    It 'copies an existing comma-containing string path unchanged' {
        $result = @(CopyAppFilesToFolder -appFiles $existing -folder $destination)
        $result.Count | Should -Be 1
        Get-Content -LiteralPath $result[0] | Should -Be 'synthetic comma app'
        $appWarnings.Count | Should -Be 0
    }

    It 'still copies a comma-separated list of existing files with whitespace and empty entries' {
        $first = Join-Path $TestDrive 'First.app'
        Set-Content -Path $first -Value 'synthetic first app'
        $result = @(CopyAppFilesToFolder -appFiles " $first, , $other, " -folder $destination)
        $result.Count | Should -Be 2
        Get-Content -LiteralPath $result[0] | Should -Be 'synthetic first app'
        Get-Content -LiteralPath $result[1] | Should -Be 'synthetic other app'
        $appWarnings.Count | Should -Be 0
    }

    It 'keeps an ambiguous comma-separated list of missing paths intact' {
        $inputPaths = "$(Join-Path $TestDrive 'missing-one.app'),$(Join-Path $TestDrive 'missing-two.app')"
        $result = @(CopyAppFilesToFolder -appFiles $inputPaths -folder $destination)
        $appWarnings.Count | Should -Be 1
        $appWarnings[0] | Should -Be "File not found: $inputPaths"
        $result.Count | Should -Be 0
    }

    It 'accepts an empty string without warnings or errors' {
        $ErrorActionPreference = 'Stop'
        $result = @(CopyAppFilesToFolder -appFiles '' -folder $destination)
        $result.Count | Should -Be 0
        $appWarnings.Count | Should -Be 0
    }
}

Describe 'App-file caller normalization' {
    It '<source> -<parameter> preserves single paths and existing-file lists' -ForEach @(
        @{ source = 'Run-AlPipeline'; parameter = 'installApps' }
        @{ source = 'Run-AlPipeline'; parameter = 'installTestApps' }
        @{ source = 'Run-AlPipeline'; parameter = 'previousApps' }
        @{ source = 'Run-AlValidation'; parameter = 'installApps' }
        @{ source = 'Run-AlValidation'; parameter = 'previousApps' }
        @{ source = 'Run-AlValidation'; parameter = 'apps' }
        @{ source = 'Run-AlCops'; parameter = 'previousApps' }
        @{ source = 'Run-AlCops'; parameter = 'apps' }
    ) {
        $normalize = Get-AppParameterNormalization -source $source -parameter $parameter
        foreach ($inputPath in @($missing, $existing)) {
            Set-Variable -Name $parameter -Value $inputPath
            . $normalize
            $result = Get-Variable -Name $parameter -ValueOnly
            @($result).Count | Should -Be 1
            @($result)[0] | Should -Be $inputPath
        }

        Set-Variable -Name $parameter -Value "$other, $other"
        . $normalize
        $result = Get-Variable -Name $parameter -ValueOnly
        @($result).Count | Should -Be 2
        $result[0] | Should -Be $other
        $result[1] | Should -Be $other

        Set-Variable -Name $parameter -Value ''
        . $normalize
        $result = Get-Variable -Name $parameter -ValueOnly
        @($result).Count | Should -Be 0
    }

    It 'Run-AlPipeline still splits AppSource IDs and HTTP(S) URL lists without network access' {
        $normalize = Get-AppParameterNormalization -source 'Run-AlPipeline' -parameter 'installApps'
        foreach ($entries in @(
            @('00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002'),
            @('https://example.invalid/first.app', 'http://example.invalid/second.zip')
        )) {
            $installApps = $entries -join ', '
            . $normalize
            @($installApps).Count | Should -Be 2
            $installApps[0] | Should -Be $entries[0]
            $installApps[1] | Should -Be $entries[1]
        }
    }
}
