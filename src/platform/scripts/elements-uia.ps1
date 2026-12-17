# Pilot elements, Windows: list and act on the UI elements of one window through UI Automation.
# Run by src/elements.js as: powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File elements-uia.ps1 <op> <base64 JSON>
# The arguments are data: base64 of UTF-8 JSON, never code. Prints one JSON object (UTF-8).
# Ops: probe | list {hwnd, max} | act {hwnd, path, role, name, action, text}. Password fields: never their value.
param([string]$Op = '', [string]$Args64 = '')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$MaxNodes = 4000
$TextCap = 400

function Out($o) { [Console]::Out.Write(($o | ConvertTo-Json -Compress -Depth 5)) }

try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
} catch {
  Out @{ ok = $false; code = 'missing'; error = 'UI Automation is not available.' }
  exit 0
}
$AE = [System.Windows.Automation.AutomationElement]
$Walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

function Cap([string]$s) { if ($null -eq $s) { return '' }; if ($s.Length -gt $TextCap) { return $s.Substring(0, $TextCap) }; return $s }

# The top-level window: the one with this handle, else the window of the focused element.
function Find-Window($hwnd) {
  if ($hwnd -is [long] -or $hwnd -is [int]) {
    if ($hwnd -gt 0) { return $AE::FromHandle([IntPtr][long]$hwnd) }
  }
  $el = $AE::FocusedElement
  $root = $AE::RootElement
  while ($null -ne $el) {
    $p = $Walker.GetParent($el)
    if ($null -eq $p -or [System.Windows.Automation.Automation]::Compare($p, $root)) { return $el }
    $el = $p
  }
  return $null
}

function Role($el) { return $el.Current.ControlType.ProgrammaticName }
function Name($el) { $n = $el.Current.Name; if (-not $n) { $n = $el.Current.HelpText }; return (Cap $n) }

function Describe($el, [string]$path) {
  $c = $el.Current
  $r = $c.BoundingRectangle
  $o = [ordered]@{ path = $path; role = $c.ControlType.ProgrammaticName; name = (Name $el); enabled = $c.IsEnabled; focused = $c.HasKeyboardFocus }
  if (-not $r.IsEmpty) { $o.x = [int]$r.X; $o.y = [int]$r.Y; $o.w = [int]$r.Width; $o.h = [int]$r.Height }
  $acts = @()
  $pats = $el.GetSupportedPatterns()
  foreach ($p in $pats) { $acts += $p.ProgrammaticName -replace 'PatternIdentifiers\.Pattern$', '' }
  $o.actions = $acts
  if ($c.IsPassword) { $o.password = $true }
  else {
    $vp = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
      $v = Cap $vp.Current.Value
      if ($v -and $v -ne $o.name) { $o.value = $v }
      $o.editable = -not $vp.Current.IsReadOnly
    } else {
      $rp = $null
      if ($el.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$rp)) { $o.value = [string]$rp.Current.Value }
    }
  }
  return $o
}

function Walk($win, [int]$limit) {
  $els = New-Object System.Collections.ArrayList
  $stack = New-Object System.Collections.Stack
  $stack.Push(@($win, ''))
  $seen = 0; $truncated = $false
  while ($stack.Count -gt 0) {
    $item = $stack.Pop(); $el = $item[0]; $path = $item[1]
    $seen++
    if ($seen -gt $MaxNodes -or $els.Count -ge $limit) { $truncated = $true; break }
    if ($el.Current.IsOffscreen -and $path) { continue }
    if ($path) { [void]$els.Add((Describe $el $path)) }
    if ($el.Current.IsPassword) { continue }
    $kids = New-Object System.Collections.ArrayList
    $k = $Walker.GetFirstChild($el)
    while ($null -ne $k -and $kids.Count -lt 500) { [void]$kids.Add($k); $k = $Walker.GetNextSibling($k) }
    for ($i = $kids.Count - 1; $i -ge 0; $i--) { $stack.Push(@($kids[$i], $(if ($path) { "$path.$i" } else { "$i" }))) }
  }
  return @{ elements = $els; truncated = $truncated }
}

function Resolve($win, [string]$path) {
  $el = $win
  foreach ($part in $path.Split('.')) {
    $i = [int]$part
    $el = $Walker.GetFirstChild($el)
    for ($j = 0; $j -lt $i -and $null -ne $el; $j++) { $el = $Walker.GetNextSibling($el) }
    if ($null -eq $el) { return $null }
  }
  return $el
}

function Act($el, [string]$action, [string]$text) {
  $p = $null
  if ($action -eq 'press') {
    if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke(); return $null }
    if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { $p.Toggle(); return $null }
    if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { $p.Select(); return $null }
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$p)) {
      if ($p.Current.ExpandCollapseState -eq 'Expanded') { $p.Collapse() } else { $p.Expand() }
      return $null
    }
    return 'This element has no press action.'
  }
  if ($action -eq 'focus') { $el.SetFocus(); return $null }
  if ($action -eq 'set_text') {
    if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$p) -and -not $p.Current.IsReadOnly) { $p.SetValue($text); return $null }
    return 'This element does not take text.'
  }
  return 'Unknown action.'
}

try {
  $a = @{}
  if ($Args64) { $a = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($Args64)) | ConvertFrom-Json }
  if ($Op -eq 'probe') { Out @{ ok = $true }; exit 0 }
  $win = Find-Window $a.hwnd
  if ($null -eq $win) { Out @{ ok = $false; code = 'nowin'; error = 'The focused app shows no accessible window.' }; exit 0 }
  $title = Cap $win.Current.Name
  if ($Op -eq 'list') {
    $limit = 400
    if ($a.max -is [int] -and $a.max -gt 0 -and $a.max -le 1000) { $limit = $a.max }
    $w = Walk $win $limit
    $proc = ''
    try { $proc = (Get-Process -Id $win.Current.ProcessId).ProcessName } catch { }
    Out ([ordered]@{ ok = $true; app = $proc; title = $title; elements = $w.elements; truncated = $w.truncated })
    exit 0
  }
  if ($Op -eq 'act') {
    $el = Resolve $win ([string]$a.path)
    if ($null -eq $el -or (Role $el) -ne $a.role -or (Name $el) -ne $a.name) {
      Out @{ ok = $false; code = 'stale'; error = 'The element changed. List the elements again.' }; exit 0
    }
    $err = Act $el ([string]$a.action) ([string]$a.text)
    if ($err) { Out @{ ok = $false; code = 'refused'; error = $err } } else { Out @{ ok = $true } }
    exit 0
  }
  Out @{ ok = $false; code = 'bad'; error = 'Unknown op.' }
} catch {
  $m = $_.Exception.Message; if ($m.Length -gt 200) { $m = $m.Substring(0, 200) }
  Out @{ ok = $false; code = 'failed'; error = $m }
}
