<#
.SYNOPSIS
    Creates a clean RallyPOS production database on Windows: no demo accounts,
    no demo events, no demo ticket codes.

.DESCRIPTION
    Setup (the default):
      1. creates a database user that owns only this database (no superuser),
      2. creates the database and loads sql\schema.sql (never sql\seed.sql),
      3. checks that it is complete and empty,
      4. writes backend\.env with new random secrets. When backend\.env exists
         it stays as it is, and the new values go to backend\.env.new.

    It never changes an existing database: when the name is taken, it stops.

    -GrantOrganizer makes an account that already signed up in the app an
    organizer, so that it can create events.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File backend\scripts\setup-production-db.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File backend\scripts\setup-production-db.ps1 -GrantOrganizer you@example.com
#>
[CmdletBinding(DefaultParameterSetName = 'Setup')]
param(
    [Parameter(ParameterSetName = 'Grant', Mandatory = $true)]
    [string]$GrantOrganizer,

    [string]$Database = 'rallypos',
    [Parameter(ParameterSetName = 'Setup')]
    [string]$AppUser = 'rallypos_app',
    [string]$DbHost = 'localhost',
    [int]$Port = 5432,
    # The PostgreSQL administrator. Its password is asked for and not stored.
    [string]$AdminUser = 'postgres',
    # Folder with psql.exe. Empty: PATH, then C:\Program Files\PostgreSQL.
    [string]$PgBin = '',
    [Parameter(ParameterSetName = 'Setup')]
    [string]$EnvFile = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$BackendDir = Split-Path -Parent $PSScriptRoot
$SchemaFile = Join-Path $BackendDir 'sql\schema.sql'
if ($PSCmdlet.ParameterSetName -eq 'Setup' -and -not $EnvFile) { $EnvFile = Join-Path $BackendDir '.env' }

function Find-Psql {
    if ($PgBin) {
        $path = Join-Path $PgBin 'psql.exe'
        if (Test-Path -LiteralPath $path) { return $path }
        throw "There is no psql.exe in $PgBin."
    }
    $onPath = Get-Command 'psql.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($onPath) { return $onPath.Path }
    $newest = Get-ChildItem -Path (Join-Path $env:ProgramFiles 'PostgreSQL\*\bin\psql.exe') -ErrorAction SilentlyContinue |
        Sort-Object { [int]($_.Directory.Parent.Name -replace '\D', '') } -Descending | Select-Object -First 1
    if ($newest) { return $newest.FullName }
    throw 'psql.exe was not found. Install PostgreSQL 16 or newer, or pass -PgBin "C:\Program Files\PostgreSQL\18\bin".'
}

# The SQL goes in through stdin, so nothing secret shows up in the process list.
function Invoke-Sql([string]$Sql, [string]$OnDatabase, [string]$User, [string]$Password, [string[]]$Options = @()) {
    $env:PGPASSWORD = $Password
    $arguments = @('-X', '-q', '-A', '-t', '-w', '-v', 'ON_ERROR_STOP=1',
        '-h', $DbHost, '-p', "$Port", '-U', $User, '-d', $OnDatabase) + $Options
    $output = $Sql | & $script:Psql @arguments
    if ($LASTEXITCODE -ne 0) { throw 'PostgreSQL reported the error above.' }
    return (@($output) -join "`n").Trim()
}

function New-Secret([int]$Bytes) {
    $buffer = New-Object byte[] $Bytes
    $random = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $random.GetBytes($buffer) } finally { $random.Dispose() }
    return [Convert]::ToBase64String($buffer).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Read-AdminPassword {
    if ($script:PasswordBefore) { return $script:PasswordBefore }
    $secure = Read-Host "Password of the PostgreSQL user '$AdminUser'" -AsSecureString
    return (New-Object Net.NetworkCredential('', $secure)).Password
}

foreach ($name in @($Database, $AdminUser) + @(if ($PSCmdlet.ParameterSetName -eq 'Setup') { $AppUser })) {
    if ($name -cnotmatch '^[a-z_][a-z0-9_]{0,62}$') {
        throw "'$name' is not a usable name: lower-case letters, digits and _ only."
    }
}
if ($DbHost -notmatch '^[A-Za-z0-9._-]+$') { throw "'$DbHost' is not a usable host name." }

$Psql = Find-Psql
$OutputEncoding = New-Object Text.ASCIIEncoding
$variables = 'PGPASSWORD', 'PGCLIENTENCODING', 'PGOPTIONS'
$before = @{}
foreach ($v in $variables) { $before[$v] = [Environment]::GetEnvironmentVariable($v) }
$PasswordBefore = $before['PGPASSWORD']
$createdUser = $false
$createdDatabase = $false
$done = $false
$admin = ''

try {
    $env:PGCLIENTENCODING = 'UTF8'   # schema.sql is UTF-8; Windows would assume its own code page
    $env:PGOPTIONS = '-c client_min_messages=warning'
    $admin = Read-AdminPassword

    # ---------------------------------------------------------------- organizer
    if ($PSCmdlet.ParameterSetName -eq 'Grant') {
        $email = $GrantOrganizer.Trim().ToLowerInvariant()
        if ($email -notmatch '^[a-z0-9.!#$%&*+/=?^_{|}~-]+@[a-z0-9.-]+$') { throw "'$GrantOrganizer' is not an email address." }
        $state = Invoke-Sql "SELECT CASE WHEN email_verified_at IS NULL THEN 'unverified' ELSE 'ok' END FROM public.users WHERE LOWER(email) = '$email';" $Database $AdminUser $admin
        if (-not $state) { throw "No account uses $email. Sign up in the app first, then run this again." }
        if ($state -ne 'ok') { throw "$email has not entered its emailed code yet. Finish signing up in the app, then run this again." }
        Invoke-Sql @"
INSERT INTO public.user_role_assignments (user_id, user_type_code, event_id)
SELECT id, 'organizer', NULL FROM public.users WHERE LOWER(email) = '$email' AND email_verified_at IS NOT NULL
ON CONFLICT (user_id, user_type_code) WHERE event_id IS NULL DO NOTHING;
"@ $Database $AdminUser $admin | Out-Null
        Write-Host "$email is an organizer now. Reload the app to see the Command Center." -ForegroundColor Green
        $done = $true
        return
    }

    # ------------------------------------------------------------------- checks
    if (-not (Test-Path -LiteralPath $SchemaFile)) { throw "$SchemaFile is missing." }
    $EnvFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($EnvFile)
    $target = $EnvFile
    if (Test-Path -LiteralPath $target) { $target = "$EnvFile.new" }
    if (Test-Path -LiteralPath $target) { throw "$target is left from an earlier run. Move it away first: it may hold the only copy of a password." }

    $version = [int](Invoke-Sql 'SHOW server_version_num;' 'postgres' $AdminUser $admin)
    if ($version -lt 160000) { throw 'RallyPOS needs PostgreSQL 16 or newer.' }
    if (Invoke-Sql "SELECT 1 FROM pg_database WHERE datname = '$Database';" 'postgres' $AdminUser $admin) {
        throw "The database '$Database' already exists and was not touched. Pass another name with -Database."
    }
    if (Invoke-Sql "SELECT 1 FROM pg_roles WHERE rolname = '$AppUser';" 'postgres' $AdminUser $admin) {
        throw "The database user '$AppUser' already exists and was not touched. Pass another name with -AppUser."
    }

    # ------------------------------------------------------------------- create
    Write-Host "Creating the database user '$AppUser' and the database '$Database' on ${DbHost}:$Port ..."
    $appPassword = New-Secret 32
    # Keep the password out of the PostgreSQL log.
    Invoke-Sql @"
SET log_statement = 'none';
SET log_min_duration_statement = -1;
SET log_min_error_statement = 'panic';
CREATE ROLE $AppUser LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '$appPassword';
"@ 'postgres' $AdminUser $admin | Out-Null
    $createdUser = $true
    Invoke-Sql "CREATE DATABASE $Database OWNER $AppUser ENCODING 'UTF8' TEMPLATE template0;" 'postgres' $AdminUser $admin | Out-Null
    $createdDatabase = $true
    Invoke-Sql "REVOKE ALL ON DATABASE $Database FROM PUBLIC;" 'postgres' $AdminUser $admin | Out-Null

    Write-Host 'Loading schema.sql ...'
    # As the app's own user, which then owns every table; all of it or nothing.
    Invoke-Sql '' $Database $AppUser $appPassword @('-1', '-f', $SchemaFile) | Out-Null

    # ------------------------------------------------------------------- verify
    $counts = Invoke-Sql @'
SELECT concat_ws(' ',
    (SELECT COUNT(*) FROM public.users), (SELECT COUNT(*) FROM public.events),
    (SELECT COUNT(*) FROM public.tenants), (SELECT COUNT(*) FROM public.ticket_uids),
    (SELECT COUNT(*) FROM public.transactions),
    (SELECT COUNT(*) FROM public.user_types WHERE code IN ('buyer', 'merchant', 'organizer', 'staff')),
    (SELECT COUNT(*) FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'email_verified_at'));
'@ $Database $AppUser $appPassword
    if ($counts -ne '0 0 0 0 0 4 1') { throw "The new database does not look right (got: $counts)." }

    # --------------------------------------------------------------------- .env
    $lines = @(
        '# Written by scripts\setup-production-db.ps1. Keep it secret and back it up:',
        '# without TICKETING_MASTER_KEY saved Void PINs and ticketing API keys cannot be read again.',
        'APP_ENV=production',
        "DATABASE_URL=postgresql://${AppUser}:$appPassword@${DbHost}:$Port/$Database",
        "JWT_SECRET=$(New-Secret 48)",
        "TICKETING_MASTER_KEY=$(New-Secret 48)",
        '',
        '# CHANGE THESE: the exact address of the app, and the host name of this API.',
        'CORS_ORIGINS=https://pos.example.com',
        'ALLOWED_HOSTS=api.example.com',
        '',
        '# FILL THESE IN: without them nobody new can sign up (see README.md).',
        'EMAIL_DELIVERY_MODE=smtp',
        'SMTP_HOST=smtp.gmail.com',
        'SMTP_PORT=465',
        'SMTP_USERNAME=',
        'SMTP_APP_PASSWORD=',
        'SMTP_FROM_NAME=RallyPOS',
        'SMTP_FROM_EMAIL=',
        '',
        'ENABLE_GOOGLE_SSO=false',
        '# Everything else has a default: see .env.example.'
    )
    # Closed to other Windows accounts before the secrets go in. No BOM: it would hide the first setting.
    New-Item -ItemType File -Path $target | Out-Null
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    & "$env:SystemRoot\System32\icacls.exe" $target /inheritance:r /grant:r "*${me}:F" '*S-1-5-18:F' '*S-1-5-32-544:F' /q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Could not restrict who may read $target." }
    [IO.File]::WriteAllText($target, (($lines -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding $false))
    $done = $true

    Write-Host ''
    Write-Host "Done. '$Database' is ready and empty." -ForegroundColor Green
    Write-Host "Settings: $target"
    Write-Host '(readable by you, Administrators and SYSTEM; give the API''s service account access if it is another one)'
    Write-Host ''
    Write-Host 'Next:'
    if ($target -ne $EnvFile) {
        Write-Host "  - $EnvFile already existed and was not changed. Copy the new values into it."
    }
    Write-Host '  - Set CORS_ORIGINS, ALLOWED_HOSTS and the SMTP_* values in it, then start the API.'
    Write-Host '  - Sign up in the app and enter the emailed code. Then make that account the organizer:'
    $same = ''
    if ($Database -ne 'rallypos') { $same += " -Database $Database" }
    if ($DbHost -ne 'localhost') { $same += " -DbHost $DbHost" }
    if ($Port -ne 5432) { $same += " -Port $Port" }
    if ($AdminUser -ne 'postgres') { $same += " -AdminUser $AdminUser" }
    Write-Host "    powershell -ExecutionPolicy Bypass -File `"$PSCommandPath`" -GrantOrganizer you@example.com$same"
}
catch {
    Write-Host ''
    Write-Host "Stopped: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
finally {
    # Take back only what this run made, so that it can simply be run again.
    if (-not $done -and $PSCmdlet.ParameterSetName -eq 'Setup') {
        try {
            if ($createdDatabase) { Invoke-Sql "DROP DATABASE $Database;" 'postgres' $AdminUser $admin | Out-Null }
            if ($createdUser) {
                Invoke-Sql "DROP ROLE $AppUser;" 'postgres' $AdminUser $admin | Out-Null
                Write-Host 'The half-made database and user from this run were removed again.'
            }
        }
        catch { Write-Host "Could not remove what this run made: database '$Database', user '$AppUser'." -ForegroundColor Yellow }
    }
    foreach ($v in $variables) { [Environment]::SetEnvironmentVariable($v, $before[$v]) }
}
