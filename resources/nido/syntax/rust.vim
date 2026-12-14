" VS Code treats cast and import aliases as keywords; symbolic operators stay unchanged.
syntax keyword rustKeyword as

" Match rust-analyzer's controlFlow color before semantic tokens arrive.
syntax keyword nidoRustControlFlow break continue return yield await
highlight default link nidoRustControlFlow @keyword.return

" A type annotation distinguishes a named constant from const fn and const blocks.
syntax keyword rustStorage const nextgroup=nidoRustConstant skipwhite skipempty
syntax match nidoRustConstant /\K\k*\ze\s*:/ contained
highlight default link nidoRustConstant rustConstant

" The bundled macro match consumes the ! in value!=other. Stop at the
" identifier so rustOperator can paint the entire comparison.
syntax match nidoRustComparisonOperand /\<\K\k*\ze!=/ display
highlight default link nidoRustComparisonOperand @variable

" Use the numeric color rust-analyzer gives byte literals in VS Code.
syntax match nidoRustByteCharacter /b'\([^\\]\|\\\(.\|x\x\{2}\)\)'/ contains=rustEscape,rustEscapeError,rustCharacterInvalid,rustCharacterInvalidUnicode
highlight default link nidoRustByteCharacter Number
