(function(root,factory){
  const api=factory();
  if(typeof module==='object'&&module.exports)module.exports=api;
  else root.ProductNameList=api;
})(typeof globalThis!=='undefined'?globalThis:this,function(){
  const key=value=>value.trim().replace(/\s+/g,' ').toLowerCase();
  function unique(values){
    const seen=new Set(),result=[];
    for(const value of values){
      const name=value.trim(),identity=key(name);
      if(!identity||seen.has(identity))continue;
      seen.add(identity);result.push(name);
    }
    return result;
  }
  function format(values){
    return values.map(value=>/[,"\r\n]/.test(value)?'"'+value.replaceAll('"','""')+'"':value).join(', ');
  }
  function parse(value){
    const names=[];let entry='',quoted=false,closed=false;
    const finish=()=>{names.push(entry);entry='';closed=false;};
    for(let i=0;i<value.length;i++){
      const char=value[i];
      if(quoted){
        if(char==='"'){
          if(value[i+1]==='"'){entry+='"';i++;}
          else{quoted=false;closed=true;}
        }else if(char==='\n'||char==='\r')throw Error('Use a single line for each quoted name.');
        else entry+=char;
      }else if(char===','||char==='\n'||char==='\r')finish();
      else if(closed){if(!/\s/.test(char))throw Error('Separate quoted names with commas.');}
      else if(char==='"'&&!entry.trim()){entry='';quoted=true;}
      else entry+=char;
    }
    if(quoted)throw Error('Close the quotation marks around the name containing a comma.');
    finish();return unique(names);
  }
  // Imported and legacy alternate-name fields already use newline, semicolon
  // or pipe separators. A comma in that stored text is part of the name.
  function storedAlternates(value){return unique(String(value||'').split(/[;\r\n|]+/));}
  return {unique,format,parse,storedAlternates};
});
