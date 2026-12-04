/** Common-source conditional Bernoulli mixture; not a model of arbitrary correlation. */
/** @param {number} p @param {number} s @param {number} f @param {number} rho @param {number} k */
export function posterior(p,s,f,rho,k) {
  if (![p,s,f,rho].every(x=>Number.isFinite(x)&&x>=0&&x<=1)||!Number.isInteger(k)||k<0||k>3) throw new RangeError("Invalid verifier model parameters");
  if(k===0)return p;
  const a=rho*s+(1-rho)*s**k,b=rho*f+(1-rho)*f**k,den=p*a+(1-p)*b;
  return den===0?null:p*a/den;
}
/** @param {number} eta @param {number} T @param {"raw"|"static"|"adaptive"} mode */
export function trajectory(eta,T,mode) {
  if(!Number.isFinite(eta)||eta<0||eta>1.1||!Number.isInteger(T)||T<0||T>12||!["raw","static","adaptive"].includes(mode))throw new RangeError("Invalid trajectory parameters");
  let e=-5;const losses=[25];
  for(let i=0;i<T;i++){
    if(mode==="adaptive"&&e===0){losses.push(0);continue;}
    let rate=mode==="static"?Math.min(eta,.425):eta;
    if(mode==="adaptive"&&!(rate>0&&rate<1))rate=.45;
    const proposal=(1-2*rate)*e;
    if(mode==="adaptive"&&!(Math.abs(proposal)<Math.abs(e)))throw new Error("Descent invariant failed");
    e=proposal;losses.push(e*e);
  }
  return losses;
}
/** @param {boolean} breach */
export function admission(breach){return breach?"Rejected: invariant breached":"Independent evidence required";}
