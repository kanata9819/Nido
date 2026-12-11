" VS Code treats cast and import aliases as keywords; symbolic operators stay unchanged.
syntax keyword rustKeyword as

" Use the numeric color rust-analyzer gives byte literals in VS Code.
syntax match nidoRustByteCharacter /b'\([^\\]\|\\\(.\|x\x\{2}\)\)'/ contains=rustEscape,rustEscapeError,rustCharacterInvalid,rustCharacterInvalidUnicode
highlight default link nidoRustByteCharacter Number
