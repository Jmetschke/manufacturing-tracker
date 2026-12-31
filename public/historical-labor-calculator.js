window.HistoricalLaborCalculator=(()=>{
  const root='/admin/historical-labor-calculator';
  const node=(tag,text,cls)=>{
    const el=document.createElement(tag);
    if(text!=null)el.textContent=text;
    if(cls)el.className=cls;
    return el;
  };
  const number=value=>value==null?'Unavailable':new Intl.NumberFormat(undefined,{maximumFractionDigits:4}).format(value);
  function duration(seconds){
    if(seconds==null||!Number.isFinite(seconds)||seconds<0)return 'Unavailable';
    if(seconds>0&&seconds<1)return number(seconds)+' sec';
    const rounded=Math.round(seconds),hours=Math.floor(rounded/3600),minutes=Math.floor(rounded%3600/60),remainder=rounded%60;
    return [hours?hours+' hr':null,minutes?minutes+' min':null,remainder||!hours&&!minutes?remainder+' sec':null].filter(Boolean).join(' ');
  }
  async function api(path){
    const response=await adminFetch(root+path,{cache:'no-store'});
    const value=await response.json().catch(()=>null);
    if(!response.ok||!value)throw Error(value?.message||'Historical timing data unavailable.');
    return value;
  }
  function field(parent,label,type){
    const wrap=node('label',label),input=node(type==='select'?'select':'input');
    if(type!=='select')input.type=type;
    input.setAttribute('aria-label',label);wrap.append(input);parent.append(wrap);return input;
  }
  const columns=[
    ['product','Production item'],['task','Historical task'],['quantity','Recorded quantity'],
    ['durationSeconds','Recorded duration'],['secondsPerUnit','Seconds per recorded unit'],['employee','Employee'],['workDate','Date'],['eligible','Included in average']
  ];
  function display(row,key){
    if(key==='durationSeconds')return duration(row[key]);
    if(key==='quantity'||key==='secondsPerUnit')return number(row[key]);
    if(key==='eligible')return row.eligible?'Yes':'No';
    return row[key]||'Unavailable';
  }
  function table(records,{sortKey=null,descending=false,onSort=null}={}){
    const scroll=node('div',null,'historical-labor-table-scroll'),result=node('table'),head=node('thead'),header=node('tr'),body=node('tbody');
    for(const [key,label] of columns){
      const th=node('th');
      if(onSort){
        const control=node('button',label+(sortKey===key?(descending?' ↓':' ↑'):''));control.type='button';control.onclick=()=>onSort(key);
        if(sortKey===key)th.setAttribute('aria-sort',descending?'descending':'ascending');
        th.append(control);
      }else th.textContent=label;
      header.append(th);
    }
    for(const record of records){
      const row=node('tr');
      for(const [key] of columns)row.append(node('td',display(record,key)));
      body.append(row);
    }
    head.append(header);result.append(head,body);scroll.append(result);return scroll;
  }
  function csvCell(value){
    let content=String(value??'');
    if(typeof value==='string'&&/^[=+\-@\t\r]/.test(content))content="'"+content;
    return '"'+content.replaceAll('"','""')+'"';
  }
  function exportRows(records){
    const headers=columns.map(([key,label])=>key==='durationSeconds'?'Recorded duration (seconds)':label);
    const csv=[headers.map(csvCell).join(','),...records.map(row=>columns.map(([key])=>csvCell(key==='eligible'?(row.eligible?'Yes':'No'):row[key])).join(','))].join('\r\n');
    const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8;'})),download=node('a');
    download.href=url;download.download='historical-labor.csv';download.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }

  let controls,sequence=0;
  async function open(itemId){
    const panel=document.getElementById('historicalLaborCalculatorPanel');
    if(controls){if(itemId)controls.selectProduct(itemId);await controls.refresh();return;}
    panel.replaceChildren(node('h3','Historical Labor Calculator'),
      node('p','Local historical timing for reference and approximate labor planning. These calculations do not change standardized production profiles, forecasts or schedules.'));
    const message=node('p');message.setAttribute('role','status');panel.append(message);
    try{
      const catalog=await api('/catalog');
      const filters=node('div',null,'historical-labor-filters');
      const productSearch=field(filters,'Search production items','search'),product=field(filters,'Production item','select');
      const taskSearch=field(filters,'Search historical tasks','search'),task=field(filters,'Historical task','select');
      const employee=field(filters,'Employee','select'),from=field(filters,'Historical date from','date'),to=field(filters,'Historical date through','date');
      const quantity=field(filters,'Desired production quantity','number');quantity.min='0';quantity.step='any';
      const refreshButton=node('button','Apply filters');refreshButton.type='button';filters.append(refreshButton);
      const calculator=node('section',null,'historical-labor-card'),metrics=node('div'),contributing=node('details');
      contributing.append(node('summary','View contributing historical timing records'));
      calculator.append(node('h4','Approximate labor estimate'),metrics,contributing);
      const browse=node('section',null,'historical-labor-card'),browseControls=node('div',null,'historical-labor-filters');
      const search=field(browseControls,'Search timing records','search'),exportButton=node('button','Export filtered CSV');exportButton.type='button';browseControls.append(exportButton);
      const recordCount=node('p'),results=node('div');
      browse.append(node('h4','Historical timing data'),browseControls,recordCount,results);
      panel.append(filters,calculator,browse);
      let records=[],sortKey='workDate',descending=true,timer;
      function options(select,rows,query,label){
        const previous=select.value,term=query.trim().toLowerCase();
        select.replaceChildren(new Option(label,''),...rows.filter(row=>row.name.toLowerCase().includes(term)||String(row.id)===previous).map(row=>new Option(row.name,String(row.id))));
        if([...select.options].some(option=>option.value===previous))select.value=previous;
      }
      function populateTasks(reset=false){
        if(reset)task.value='';
        const ids=product.value?new Set(catalog.pairs.filter(row=>String(row.itemId)===product.value).map(row=>row.taskId)):null;
        options(task,catalog.tasks.filter(row=>!ids||ids.has(row.id)),taskSearch.value,'All historical tasks');
      }
      options(product,catalog.items,'','All production items');if(itemId)product.value=String(itemId);populateTasks();
      employee.replaceChildren(new Option('All employees',''),...catalog.employees.map(name=>new Option(name,name)));
      productSearch.oninput=()=>options(product,catalog.items,productSearch.value,'All production items');
      taskSearch.oninput=()=>populateTasks();
      product.onchange=()=>{taskSearch.value='';populateTasks(true);refresh();};
      for(const input of [task,employee,from,to])input.onchange=refresh;
      quantity.oninput=()=>{clearTimeout(timer);timer=setTimeout(refresh,250);};
      refreshButton.onclick=refresh;
      search.oninput=renderTable;
      function filtered(){
        const term=search.value.trim().toLowerCase();
        const rows=records.filter(row=>!term||columns.some(([key])=>display(row,key).toLowerCase().includes(term)));
        return rows.sort((a,b)=>{
          const first=a[sortKey],second=b[sortKey];
          if(first==null&&second==null)return 0;
          if(first==null)return 1;if(second==null)return -1;
          const order=typeof first==='number'||typeof first==='boolean'?Number(first)-Number(second):String(first).localeCompare(String(second));
          return descending?-order:order;
        });
      }
      exportButton.onclick=()=>exportRows(filtered());
      function renderTable(){
        const rows=filtered();
        recordCount.textContent=number(rows.length)+' of '+number(records.length)+' timing records · '+number(rows.filter(row=>row.eligible).length)+' eligible';
        exportButton.disabled=!rows.length;
        results.replaceChildren(rows.length?table(rows,{sortKey,descending,onSort:key=>{descending=key===sortKey?!descending:false;sortKey=key;renderTable();}}):node('p','No historical timing records match these filters.'));
      }
      function renderEstimate(value){
        const summary=value.summary;
        contributing.hidden=!summary?.observations;
        while(contributing.children.length>1)contributing.lastElementChild.remove();
        if(!summary){
          metrics.replaceChildren(node('p','Select a production item and historical task to calculate an approximate labor estimate.'));
          return;
        }
        const grid=node('div',null,'historical-labor-metrics');
        for(const [label,answer] of [
          ['Estimated total labor',duration(summary.estimatedSeconds)],
          ['Historical average',summary.secondsPerUnit==null?'Unavailable':number(summary.secondsPerUnit)+' sec / recorded unit'],
          ['Eligible observations',number(summary.observations)],
          ['Total historical recorded quantity',number(summary.recordedQuantity)],
          ['Historical date range',summary.first?summary.first+' to '+summary.last:'Unavailable']
        ]){
          const cell=node('div');cell.append(node('span',label),node('strong',answer));grid.append(cell);
        }
        metrics.replaceChildren(grid);
        if(!summary.observations)metrics.append(node('p','No usable historical timing data is available for this selection.'));
        else if(!quantity.value)metrics.append(node('p','Enter the desired quantity to estimate total labor.'));
        if(value.reviewedBasis){
          const evidence=value.reviewedBasis;
          metrics.append(node('p','Previously reviewed measurement basis: '+evidence.unit+(evidence.first?' ('+evidence.first+' to '+evidence.last+')':'')+'. Original timing rows do not record a unit. Use a quantity expressed in the same basis as the historical records.'));
        }else metrics.append(node('p','Original recorded measurement basis is unknown. Interpret the entered quantity using the same basis as the original records.'));
        metrics.append(node('p','Weighted average = total eligible recorded labor seconds ÷ total eligible recorded quantity. Completed observations with positive duration and quantity contribute; '+summary.excluded+' other records remain available below.'));
        if(summary.observations)contributing.append(table(value.records.filter(row=>row.eligible)));
      }
      async function refresh(){
        const token=++sequence;message.textContent='Loading local historical timing records…';
        const params=new URLSearchParams();
        for(const [key,input] of [['itemId',product],['taskId',task],['employee',employee],['from',from],['to',to],['quantity',quantity]])if(input.value)params.set(key,input.value);
        try{
          const value=await api('/records?'+params);
          if(token!==sequence)return;
          records=value.records;renderEstimate(value);renderTable();message.textContent='';
        }catch(error){if(token===sequence){message.textContent=error.message;records=[];renderTable();metrics.replaceChildren(node('p','Historical estimate unavailable.'));contributing.hidden=true;}}
      }
      controls={refresh,selectProduct:id=>{product.value=String(id);taskSearch.value='';populateTasks(true);}};await refresh();
    }catch(error){message.textContent=error.message;}
  }
  return {open};
})();
