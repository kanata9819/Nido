" Independent, single-line matches keep large application logs cheap to scroll.
" Neovim's own generic log syntax comes first in 'runtimepath'; this one replaces it.
if exists('b:current_syntax') && b:current_syntax !=# 'log'
  finish
endif

syntax clear
syntax case ignore
" The backtracking engine is cheaper for these single-line tokens on dense logs.
syntax match nidoLogNumber display /\%#=1\<\%(0x[0-9a-f]\+\|\d\+\%(\.\d\+\)\?\%([eE][+-]\?\d\+\)\?\)\>/
syntax keyword nidoLogBoolean true false null nil none
syntax keyword nidoLogTrace trace verbose
syntax keyword nidoLogDebug debug
syntax keyword nidoLogInfo info information notice
syntax keyword nidoLogWarning warn warning
syntax keyword nidoLogError error errors err fatal panic critical crit alert emergency emerg severe failed failure
syntax match nidoLogTimestamp display /\%#=1\<\d\{4}-\d\d-\d\d\%([Tt ]\d\d:\d\d:\d\d\%([.,]\d\+\)\?\%([Zz]\|[+-]\d\d:\?\d\d\)\?\)\?/
syntax match nidoLogTimestamp display /\%#=1\<\d\d:\d\d:\d\d\%([.,]\d\+\)\?\%([Zz]\|[+-]\d\d:\?\d\d\)\?/
syntax match nidoLogString display /\%#=1"[^"\\]*\%(\\.[^"\\]*\)*"/
syntax match nidoLogString display /\%#=1'[^'\\]*\%(\\.[^'\\]*\)*'/
syntax sync minlines=1 maxlines=1

highlight default link nidoLogNumber Number
highlight default link nidoLogBoolean Boolean
highlight default link nidoLogTrace Comment
highlight default link nidoLogDebug DiagnosticInfo
highlight default link nidoLogInfo Number
highlight default link nidoLogWarning DiagnosticWarn
highlight default link nidoLogError DiagnosticError
highlight default link nidoLogTimestamp Comment
highlight default link nidoLogString String

let b:current_syntax = 'log'
