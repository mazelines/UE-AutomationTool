@echo off
REM ============================================================================
REM AltavaEngine Install Build - Post-build Script
REM 빌드 후처리: PDB 정리, 로그 저장, 결과 요약
REM ============================================================================

setlocal enabledelayedexpansion

REM 스크립트 경로 설정
set "SCRIPT_DIR=%~dp0"
if not "%REPO_ROOT%"=="" (
    set "ROOT_DIR=%REPO_ROOT%"
) else (
    REM ponytail: fallback for running this bat standalone outside AutomationMonitor, which
    REM always sets REPO_ROOT to the selected UE clone before invoking this script.
    set "ROOT_DIR=%SCRIPT_DIR%..\..\"
    pushd "%ROOT_DIR%"
    set "ROOT_DIR=%CD%"
    popd
)

echo.
echo ============================================================
echo  [POST-BUILD] AltavaEngine Install Build Post-processing
echo ============================================================
echo.

REM 환경변수 확인
if "%BUILD_OUTPUT_DIR%"=="" set "BUILD_OUTPUT_DIR=LocalBuilds\Engine"
if "%BUILD_LOG_DIR%"=="" set "BUILD_LOG_DIR=LocalBuilds\Logs"
if "%DISTRIBUTION_TYPE%"=="" set "DISTRIBUTION_TYPE=Developer"
if "%BUILD_RESULT%"=="" set "BUILD_RESULT=0"

REM Keep BuildGraph's platform layout. Legacy flattened builds remain readable.
if "%BUILT_DIRECTORY%"=="" set "BUILT_DIRECTORY=%ROOT_DIR%\%BUILD_OUTPUT_DIR%"
set "FINAL_INSTALL_ROOT=%BUILT_DIRECTORY%"
if exist "%BUILT_DIRECTORY%\Windows\" set "FINAL_INSTALL_ROOT=%BUILT_DIRECTORY%\Windows"
set "WINDOWS_BUILD_DIR=%FINAL_INSTALL_ROOT%"
set "FINAL_ENGINE_DIR=%FINAL_INSTALL_ROOT%\Engine"
set "LOG_DIR=%BUILD_LOG_DIR%"
if not "%BUILD_LOG_DIR:~1,1%"==":" if not "%BUILD_LOG_DIR:~0,2%"=="\\" set "LOG_DIR=%ROOT_DIR%\%BUILD_LOG_DIR%"
if not exist "%LOG_DIR%" mkdir "%LOG_DIR%"
if not exist "%LOG_DIR%" exit /b 1

REM ----------------------------------------------------------------------------
REM 1. 빌드 결과 확인
REM ----------------------------------------------------------------------------
echo [1/4] Checking build result...

if "%BUILD_RESULT%" neq "0" (
    echo [ERROR] Build failed with error code: %BUILD_RESULT%
    echo         Check the log file for details.
    goto :save_summary
)

echo [2/5] Validating installed build layout...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%Finalize-InstalledBuild.ps1"
if errorlevel 1 (
    set "BUILD_RESULT=1"
    goto :save_summary
)
echo       Installed root: %FINAL_INSTALL_ROOT%
echo.

REM ----------------------------------------------------------------------------
REM 3. PDB 파일 정리
REM ----------------------------------------------------------------------------
echo [3/5] Cleaning PDB files...

REM FINAL_ENGINE_DIR이 설정되어 있으면 사용, 없으면 WINDOWS_BUILD_DIR 사용
set "CLEAN_DIR=%WINDOWS_BUILD_DIR%"
if not "%FINAL_ENGINE_DIR%"=="" (
    if exist "%FINAL_ENGINE_DIR%" (
        set "CLEAN_DIR=%FINAL_ENGINE_DIR%"
    )
)

if /i "%DISTRIBUTION_TYPE%"=="Artist" (
    set "PDB_COUNT=0"
    set "PDB_SIZE=0"
    
    for /r "%CLEAN_DIR%" %%f in (*.pdb) do (
        set /a PDB_COUNT+=1
        del "%%f" 2>nul
    )
    
    if !PDB_COUNT! gtr 0 (
        echo       Deleted !PDB_COUNT! PDB file^(s^).
    ) else (
        echo       No PDB files found.
    )
) else (
    echo       PDB cleanup skipped ^(Developer distribution - PDB preserved^).
)

REM ----------------------------------------------------------------------------
REM 4. 빌드 크기 계산
REM ----------------------------------------------------------------------------
echo [4/5] Calculating build size...

set "TOTAL_SIZE=0"
set "FILE_COUNT=0"

REM FINAL_ENGINE_DIR이 설정되어 있으면 사용, 없으면 WINDOWS_BUILD_DIR 사용
set "SIZE_DIR=%WINDOWS_BUILD_DIR%"
if not "%FINAL_ENGINE_DIR%"=="" (
    if exist "%FINAL_ENGINE_DIR%" (
        set "SIZE_DIR=%FINAL_INSTALL_ROOT%"
    )
)

for /r "%SIZE_DIR%" %%f in (*.*) do (
    set /a FILE_COUNT+=1
)

REM PowerShell을 사용하여 정확한 크기 계산
set "SIZE_GB=0"
if exist "%SIZE_DIR%" (
    for /f "usebackq" %%a in (`powershell -NoProfile -Command "try { [math]::Round((Get-ChildItem -Path '%SIZE_DIR%' -Recurse -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum / 1GB, 2) } catch { 0 }"`) do (
        set "SIZE_GB=%%a"
    )
)

echo       Total files: %FILE_COUNT%
echo       Total size: approximately %SIZE_GB% GB

REM ----------------------------------------------------------------------------
REM 5. 빌드 요약 저장
REM ----------------------------------------------------------------------------
:save_summary
echo [5/5] Saving build summary...

set "SUMMARY_FILE=%LOG_DIR%\build_summary_%BUILD_TIMESTAMP%.txt"

(
    echo ============================================================
    echo  AltavaEngine Install Build Summary
    echo ============================================================
    echo.
    echo Build Information:
    echo   Version: %ENGINE_VERSION%
    echo   Build Number: %BUILD_NUMBER%
    echo   Build Label: %BUILD_LABEL%
    echo   Timestamp: %BUILD_TIMESTAMP%
    echo.
    echo Build Configuration:
    echo   Platform: %TARGET_PLATFORM%
    echo   Game Configurations: %GAME_CONFIGURATIONS%
    echo   Editor Only: %HOST_PLATFORM_EDITOR_ONLY%
    echo   With DDC: %WITH_DDC%
    echo.
    echo Build Result:
    if "%BUILD_RESULT%"=="0" (
        echo   Status: SUCCESS
        if not "%FINAL_ENGINE_DIR%"=="" (
            if exist "%FINAL_ENGINE_DIR%" (
                echo   Output: %FINAL_INSTALL_ROOT%
            ) else (
                echo   Output: %WINDOWS_BUILD_DIR%
            )
        ) else (
            echo   Output: %WINDOWS_BUILD_DIR%
        )
        echo   Files: %FILE_COUNT%
        echo   Size: %SIZE_GB% GB
    ) else (
        echo   Status: FAILED
        echo   Error Code: %BUILD_RESULT%
    )
    echo.
    echo ============================================================
) > "%SUMMARY_FILE%"
if errorlevel 1 exit /b 1

echo       Summary saved: %SUMMARY_FILE%

REM ----------------------------------------------------------------------------
REM 결과 출력
REM ----------------------------------------------------------------------------
echo.
echo ============================================================
if "%BUILD_RESULT%"=="0" (
    echo  [POST-BUILD] Post-processing completed successfully!
    echo.
    if not "%FINAL_ENGINE_DIR%"=="" (
        if exist "%FINAL_ENGINE_DIR%" (
            echo  Build Output: %FINAL_INSTALL_ROOT%
        ) else (
            echo  Build Output: %WINDOWS_BUILD_DIR%
        )
    ) else (
        echo  Build Output: %WINDOWS_BUILD_DIR%
    )
) else (
    echo  [POST-BUILD] Build failed. Check logs for details.
    echo.
    echo  Log Directory: %LOG_DIR%
)
echo ============================================================
echo.

exit /b %BUILD_RESULT%

