" The native identifier is transparent. Color its text without changing its
" nextgroup rules or overriding contained keywords such as built-in globals.
syntax match nidoTypeScriptVariable /\<\K\k*/ contained containedin=typescriptIdentifierName display
highlight default link nidoTypeScriptVariable @variable

" Let ordinary bindings inherit the value color and keep import keywords and strings.
syntax region typescriptImportBlock matchgroup=typescriptBraces start=/{/ end=/}/ contained contains=typescriptImport,typescriptImportType,typescriptString fold
highlight default link typescriptImportBlock typescriptDefaultImportName

" Vim also lists these common local names as Window properties. Keep bare
" references in the value color without changing qualified members or globals.
syntax keyword nidoTypeScriptValueName contained containedin=typescriptIdentifierName status name length
highlight default link nidoTypeScriptValueName @variable

" Continue type-only imports into their named bindings, including multiline imports.
syntax keyword typescriptImportType type contained nextgroup=nidoTypeImportBlock,typescriptDefaultImportName skipwhite skipnl
syntax region nidoTypeImportBlock matchgroup=typescriptBraces start=/{/ end=/}/ contained contains=typescriptImport fold

" Color unclassified properties while preserving built-in member syntax.
syntax match typescriptProp contained /\K\k*!\?/ contains=@props nextgroup=@afterIdentifier skipwhite skipempty

" Native syntax groups await with async; VS Code treats only await as control flow.
syntax keyword typescriptAwait await nextgroup=@typescriptValue,typescriptUsing skipwhite
syntax cluster typescriptTopExpression add=typescriptAwait

" Match semantic colors only inside signatures and class members. A property
" and a method can have the same spelling, as can a parameter and a local.
" The native parameter cluster is also used for catch bindings and destructuring.
syntax match nidoTypedParameter contained /\<\%(\<catch\s*(\s*\|{[^{}()]*\)\@80<!\K\k*\ze?\?\s*:/
syntax cluster typescriptParameterList add=nidoTypedParameter
highlight default link nidoTypedParameter @variable.parameter
syntax match nidoMethodName contained /#\?\K\k*\ze\s*[(<]/ nextgroup=@memberNextGroup skipwhite
syntax cluster typescriptMembers add=nidoMethodName
highlight default link nidoMethodName @function.method

" Matches let object-key context take priority over these contextual keywords.
syntax clear typescriptCastKeyword
syntax match typescriptCastKeyword /\<as\>/ nextgroup=typescriptConstAssertion,@typescriptType skipwhite
syntax match typescriptCastKeyword /\<satisfies\>/ nextgroup=@typescriptType skipwhite
syntax match typescriptObjectLabel contained /\k\+\_s*/ nextgroup=typescriptObjectColon,@typescriptCallImpl skipwhite skipempty
" A const assertion is a modifier, while named types after as retain type colors.
syntax keyword typescriptConstAssertion const contained nextgroup=@typescriptTypeOperator skipwhite skipempty

" Let contained parameter types finish before the outer arrow can end the signature.
syntax region typescriptArrowFuncDef contained start=/(\%(\_[^()]\+\|(\_[^()]*)\)*):/
  \ matchgroup=typescriptArrowFunc end=/=>/
  \ contains=typescriptArrowFuncArg,typescriptTypeAnnotation,@typescriptCallSignature
  \ nextgroup=@typescriptExpression,typescriptBlock skipwhite skipempty
