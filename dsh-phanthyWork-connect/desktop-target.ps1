# Locate the OFFICIAL Phanthy Code headless server that the PhanthyWork desktop
# app starts (`phanthy-codeo serve --desktop`) and return its loopback attach
# parameters as JSON on stdout.
#
# This reads ONLY the official server's own loopback basic-auth credentials and
# listening port. It never reads OAuth tokens, credential files, cookies, device
# proofs, or signing keys, and it never sends a request to any upstream service.
# The credentials are the same loopback values the official CLI's
# `--password` / `--username` flags accept (PHANTHY_CODEO_SERVER_*), but this
# plugin calls the server's local REST API directly rather than invoking
# `phanthy-codeo run --attach`.
#
# If PHANTHY_ATTACH_URL / PHANTHY_ATTACH_USERNAME / PHANTHY_ATTACH_PASSWORD are
# supplied by the caller they are echoed back and no process inspection runs.

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Emit($obj) {
  [Console]::Out.Write(($obj | ConvertTo-Json -Compress))
}

try {
  # Explicit configuration always wins (e.g. a user-managed `phanthy-codeo serve`).
  $explicitUrl = $env:PHANTHY_ATTACH_URL
  if ($explicitUrl) {
    Emit @{ ok = $true; url = $explicitUrl; username = ($env:PHANTHY_ATTACH_USERNAME); password = ($env:PHANTHY_ATTACH_PASSWORD); source = 'env' }
    return
  }

  $procs = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
    $_.CommandLine -and $_.CommandLine -match 'phanthy-codeo' -and $_.CommandLine -match 'serve' -and $_.CommandLine -match '--desktop'
  }
  if (-not $procs) { Emit @{ ok = $false; error = 'official desktop serve process not found' }; return }

  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class PhanthyEnvPeek {
  [StructLayout(LayoutKind.Sequential)] public struct PBI { public IntPtr A,B,C,D,E,F; }
  [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr h,int c,ref PBI p,int len,out int r);
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint a,bool i,uint pid);
  [DllImport("kernel32.dll")] public static extern bool ReadProcessMemory(IntPtr h,IntPtr a,byte[] b,int s,out int r);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  static long Ptr(IntPtr h,IntPtr a){ byte[] b=new byte[8]; int r; ReadProcessMemory(h,a,b,8,out r); return BitConverter.ToInt64(b,0); }
  public static string Get(uint pid,string key){
    IntPtr h=OpenProcess(0x0410,false,pid); if(h==IntPtr.Zero) return null;
    try {
      PBI p=new PBI(); int r;
      if(NtQueryInformationProcess(h,0,ref p,Marshal.SizeOf(typeof(PBI)),out r)!=0) return null;
      long peb=p.B.ToInt64(); long pp=Ptr(h,new IntPtr(peb+0x20)); if(pp==0) return null;
      long env=Ptr(h,new IntPtr(pp+0x80));
      byte[] sz=new byte[8]; int rr; ReadProcessMemory(h,new IntPtr(pp+0x3F0),sz,8,out rr);
      long envSize=BitConverter.ToInt64(sz,0);
      if(env==0 || envSize<=0 || envSize>200000) return null;
      byte[] buf=new byte[envSize]; int rd;
      if(!ReadProcessMemory(h,new IntPtr(env),buf,(int)envSize,out rd)) return null;
      string s=Encoding.Unicode.GetString(buf,0,rd);
      foreach(var part in s.Split('\0')){
        int eq=part.IndexOf('='); if(eq<=0) continue;
        if(part.Substring(0,eq)==key) return part.Substring(eq+1);
      }
      return null;
    } finally { CloseHandle(h); }
  }
}
'@ -ErrorAction Stop

  foreach ($p in $procs) {
    $pidValue = [uint32]$p.ProcessId
    $pass = [PhanthyEnvPeek]::Get($pidValue, 'PHANTHY_CODEO_SERVER_PASSWORD')
    $user = [PhanthyEnvPeek]::Get($pidValue, 'PHANTHY_CODEO_SERVER_USERNAME')
    if (-not $user) { $user = 'phanthy-codeo' }

    $conn = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object {
      $_.OwningProcess -eq $p.ProcessId -and $_.LocalAddress -eq '127.0.0.1'
    } | Select-Object -First 1

    if ($conn -and $pass) {
      Emit @{ ok = $true; url = ("http://127.0.0.1:{0}" -f $conn.LocalPort); username = $user; password = $pass; source = 'desktop-serve'; pid = $p.ProcessId }
      return
    }
  }

  Emit @{ ok = $false; error = 'official server port/password not readable; start PhanthyWork desktop and sign in, or set PHANTHY_ATTACH_URL/USERNAME/PASSWORD' }
}
catch {
  Emit @{ ok = $false; error = ('discovery failed: ' + $_.Exception.Message) }
}
