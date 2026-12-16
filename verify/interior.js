// Floor-plan coordinates use feet. Door spans use inches. Geometry-only
// spans are distinct from confirmed nominal sizes for supply requests.
export function partitions(plan) {
  if (!plan || !Array.isArray(plan.walls) || !Array.isArray(plan.doors) ||
      plan.walls.length>2000 || plan.doors.length>1000) throw new Error("Invalid interior plan.");
  const ids=new Set();
  const runs=plan.walls.map(line=>{
    if(!Array.isArray(line)||line.length!==4||!line.every(Number.isFinite))throw new Error("Invalid partition.");
    const [x,y,u,v]=line,length=Math.hypot(u-x,v-y);
    if(length<.01||length>1000)throw new Error("Check partition length.");
    return {x,y,dx:(u-x)/length,dy:(v-y)/length,length,doors:[],solid:[]};
  });
  for(const d of plan.doors){
    const r=runs[d.wall];
    if(!Number.isInteger(d.wall)||!r||typeof d.id!=="string"||!/^[a-zA-Z0-9_-]{1,32}$/.test(d.id)||ids.has(d.id)||
       !Number.isFinite(d.offset)||!Number.isFinite(d.span)||d.span<6||d.span>240||
       typeof d.type!=="string"||typeof d.room!=="string"||
       ![d.width,d.height].every(n=>n==null||Number.isFinite(n)&&n>0&&n<=240))throw new Error("Check interior doors.");
    ids.add(d.id);
    r.doors.push({...d,start:d.offset-d.span/24,end:d.offset+d.span/24,at:[r.x+r.dx*d.offset,r.y+r.dy*d.offset]});
  }
  for(const r of runs){
    let from=0;
    for(const d of r.doors.sort((a,b)=>a.start-b.start)){
      if(d.start<from-.01||d.end>r.length+.01)throw new Error("Check wall clearance for "+d.id);
      if(d.start>from+.01)r.solid.push([from,d.start]);
      from=d.end;
    }
    if(from<r.length-.01)r.solid.push([from,r.length]);
  }
  return runs;
}

export function drawInterior(T,plan,W) {
  const group=new T.Group(),hits=[],doors=new Map();
  const mat=color=>new T.MeshStandardMaterial({color,roughness:.8});
  const plaster=mat(0xf3eee5), cap=mat(0x334353),jamb=mat(0xd2ab76),oak=mat(0xb6692f),active=mat(0x009e9c);
  const box=(parent,m,x,y,z,w,h,t)=>{
    const mesh=new T.Mesh(new T.BoxGeometry(w,h,t),m);
    mesh.position.set(x,y,z);mesh.castShadow=mesh.receiveShadow=true;parent.add(mesh);return mesh;
  };
  for(const r of partitions(plan)){
    const run=new T.Group();
    run.position.copy(W(r.x,r.y));run.rotation.y=-Math.atan2(r.dy,r.dx);group.add(run);
    for(const [a,b] of r.solid){
      box(run,plaster,(a+b)/2,4.24,0,b-a,8.48,.375);
      box(run,cap,(a+b)/2,8.51,0,b-a,.06,.38);
    }
    for(const d of r.doors){
      const parts=[],h=(d.height||96)/12,w=d.end-d.start,side=d.side===-1?-1:1;
      const add=(x,z,len,t,angle=0)=>{
        const leaf=box(run,oak,x,h/2,z,len,h,t);leaf.rotation.y=angle;
        parts.push(leaf);
      };
      for(const edge of [d.start,d.end])box(run,jamb,edge,h/2,0,.09,h,.5);
      // A low sill marker and open leaves keep openings readable from above.
      const marker=box(run,oak,d.offset,.03,0,w,.06,.53);
      parts.push(marker);
      if(/pocket|barn|concealed/i.test(d.type))add(d.offset,side*.24,w-.1,.16);
      else {
        const pair=d.leaves>1;
        for(const end of pair?[0,1]:[d.hinge?1:0]){
          const l=(w-.12)/(pair?2:1),dir=end?-1:1,theta=side*dir*Math.PI*.31;
          add((end?d.end:d.start)+dir*l*.5*Math.cos(theta),dir*l*.5*Math.sin(theta),l,.17,-theta);
        }
      }
      const target=box(run,new T.MeshBasicMaterial({visible:false}),d.offset,h/2,0,w,h,1.45);
      for(const mesh of [...parts,target]){mesh.userData.door=d.id;hits.push(mesh);}
      doors.set(d.id,{...d,parts});
    }
  }
  return {group,hits,doors,highlight(id){
    for(const d of doors.values())for(const m of d.parts)m.material=d.id===id?active:oak;
  }};
}
