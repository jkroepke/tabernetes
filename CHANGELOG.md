## v3.4.1 (2027-01-01)

### Bug Fixes

* an idle node of join --here takes 12 % less CPU (#324)
* the cursor of the terminal does not blink, so an idle page draws nothing (#323)
* a blinking cursor does not draw the page 60 times per second (#320)

## v3.4.0 (2027-01-01)

### Features

* the first volume of a page needs no wait (#311)
* a node in the tab starts with less CPU time (#310)
* let nodes of join --here ask the next image mirror (#307)

### Bug Fixes

* a program on several CPUs starts others about 15 % faster (#319)
* less waiting for pods with 1 GiB, kubectl cp and the node image (#316)
* a return visit and the first one after an update start sooner (#315)
* kubectl delete, wait and logs -f, namespaces and Jobs without fixed waits (#314)
* no fixed waits in the proxy, a reset and the tab node (#313)
* probes and load balancers without fixed waits (#312)
* one local-path-provisioner works for all Docker nodes (#306)
* pods with volumes start without fixed waits, a reload costs less CPU (#309)
* **deps:** update all dependencies (#303)

## v3.3.0 (2026-12-31)

### Features

* PersistentVolumeClaims on the nodes of join --here (#299)
* the first kubectl of a visit answers sooner (#302)
* compiled pages are joined by what ran in them (#300)
* volumes on Docker nodes with the StorageClass local-path (#297)
* the compiled pages of a program that runs for a while are one module (#289)
* compiled pages of the pod CPU have less code (#287)

### Bug Fixes

* the pod CPU does less work for pages of code (#295)
* an idle control plane needs half of the CPU time (#296)
* a node in the tab tells at once that it is Ready (#294)
* an unchanged cluster does not wake up for its snapshot (#291)
* pods that ended leave no zombie on a node (#286)
* the last changes before the last tab closes survive an update (#285)

