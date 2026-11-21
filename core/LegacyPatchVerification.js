import { parse } from 'acorn';

/** Static inspection only. Never execute generated code in the SOMA host. */
export function inspectLegacyPatch(code) {
    if(typeof code!=='string'||!code.trim()||Buffer.byteLength(code,'utf8')>1024*1024) return {
        success:false,passed:false,syntaxValid:false,code:'INVALID_PATCH',method:'static_syntax_only',error:'Patch must be nonempty JavaScript under 1 MiB.'};
    try {parse(code,{ecmaVersion:'latest',sourceType:'module',allowHashBang:true});}
    catch {return {success:false,passed:false,syntaxValid:false,code:'INVALID_PATCH_SYNTAX',method:'static_syntax_only',error:'Patch syntax is invalid.'};}
    return {success:false,passed:false,syntaxValid:true,code:'ISOLATED_EXECUTION_REQUIRED',method:'static_syntax_only',
        error:'Syntax was checked without running the patch. Functional verification requires the governed isolated-candidate pipeline and explicit integration tests; automatic legacy promotion is blocked.'};
}
