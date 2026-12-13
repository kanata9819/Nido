" Give ordinary names a color while rust-analyzer is catching up. Later matches
" at the same position (calls, macros, paths, byte strings, etc.) take priority.
syntax match nidoRustVariable /\<\K\k*/ display
highlight default link nidoRustVariable @variable
highlight default link rustRawIdent @variable
