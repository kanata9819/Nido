" JSX also sources javascript.vim. Keep native keywords, literals and comments
" in charge while ordinary identifiers wait for the language server.
" Include $ in names but leave the opening ${ of template expressions alone.
syntax match nidoJavaScriptVariable /\%(\K\|\${\@!\)\%(\k\|\$\)*/ display
syntax cluster javaScriptEmbededExpr add=nidoJavaScriptVariable
highlight default link nidoJavaScriptVariable @variable
