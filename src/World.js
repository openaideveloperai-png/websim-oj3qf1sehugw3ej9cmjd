import * as THREE from 'three';
import { boxUnwrapUVs, surfaceManager } from './utils.js';
import { Vehicle } from './Vehicle.js';

export class World {
    constructor(scene) {
        this.scene = scene;
        this.mapGroup = new THREE.Group();
        this.scene.add(this.mapGroup);
        
        this.items = [];
        this.killBricks = [];
        this.collidables = [];
        this.launchPads = [];
        this.teleporters = [];
        
        this.vehicles = [];
        this.animated = [];

        this.bgm = null;

        this.skyboxMesh = null;
        // Far-region helpers
        this.skyEdge = null;
        this.blackBox = null;
        this.colorSphere = null;
        this.innerColorSphere = null;
        this.setupSkybox();
        this.loadMap('platform');
    }

    setupSkybox() {
        const loader = new THREE.TextureLoader();
        
        const loadSide = (path) => {
            const tex = loader.load(path);
            tex.colorSpace = THREE.SRGBColorSpace;
            return new THREE.MeshBasicMaterial({ map: tex, side: THREE.BackSide, depthWrite: false });
        };

        const matDN = loadSide('/null_plainsky512_dn.jpg');
        // Fix orientation of bottom face - User requested rotation
        matDN.map.center.set(0.5, 0.5);
        matDN.map.rotation = Math.PI; // Rotated 180 degrees

        const materials = [
            loadSide('/null_plainsky512_rt.jpg'), // px
            loadSide('/null_plainsky512_lf.jpg'), // nx
            loadSide('/null_plainsky512_up.jpg'), // py
            matDN,                                  // ny
            loadSide('/null_plainsky512_bk.jpg'), // pz
            loadSide('/null_plainsky512_ft.jpg')  // nz
        ];

        const geo = new THREE.BoxGeometry(400, 400, 400);
        this.skyboxMesh = new THREE.Mesh(geo, materials);
        this.skyboxMesh.renderOrder = -Infinity;
        this.scene.add(this.skyboxMesh);

        // Add a subtle "edge" layer: an inward-facing sphere with a gradient shader
        // that darkens the sky toward the horizon/edges to give the sky more presence.
        const sphereGeo = new THREE.SphereGeometry(380, 32, 32);
        // Inward-facing
        sphereGeo.scale(-1, 1, 1);

        const edgeMat = new THREE.ShaderMaterial({
            transparent: true,
            depthWrite: false,
            uniforms: {
                uColor: { value: new THREE.Color(0x000000) },
                uStrength: { value: 0.45 }, // overall darkness
                uHorizonSoftness: { value: 0.7 } // falloff
            },
            vertexShader: `
                varying vec3 vWorldPos;
                void main() {
                    vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
                    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }
            `,
            fragmentShader: `
                varying vec3 vWorldPos;
                uniform vec3 uColor;
                uniform float uStrength;
                uniform float uHorizonSoftness;
                void main() {
                    // Normalize world pos to approximate view direction from center
                    vec3 dir = normalize(vWorldPos);
                    // Y component indicates up/down; near zero -> horizon
                    float horizonFactor = 1.0 - smoothstep(-uHorizonSoftness, uHorizonSoftness, dir.y);
                    // Emphasize edges (toward sides) slightly by using xz length on unit sphere
                    float sideFactor = smoothstep(0.6, 0.95, length(dir.xz));
                    // Combine for final mask
                    float mask = clamp(horizonFactor * mix(0.6, 1.0, sideFactor), 0.0, 1.0);
                    // Final color mixes transparent darkening
                    vec3 col = mix(vec3(0.0), uColor, mask * uStrength);
                    gl_FragColor = vec4(col, mask * uStrength);
                }
            `
        });

        const edgeSphere = new THREE.Mesh(sphereGeo, edgeMat);
        edgeSphere.renderOrder = 1000;
        edgeSphere.frustumCulled = false;
        // Keep it following the camera in update loop via reference
        this.skyEdge = edgeSphere;
        this.scene.add(edgeSphere);
    }

    clear() {
        this.items.forEach(mesh => {
            this.mapGroup.remove(mesh);
            if (mesh.geometry) mesh.geometry.dispose();
        });
        
        this.bgm = null;

        // Clear Vehicles
        this.vehicles.forEach(v => {
            this.scene.remove(v.mesh);
            // v.dispose();
        });
        this.vehicles = [];
        this.animated = [];

        this.items = [];
        this.collidables = [];
        this.killBricks = [];
        this.launchPads = [];
        this.teleporters = [];
    }

    loadMap(name) {
        this.clear();
        switch(name) {
            case 'baseplate': this.setupBaseplate(); break;
            case 'platform': this.setupPlatform(); break;
            default: console.warn("Unknown map: " + name); this.setupPlatform(); break;
        }
    }

    // New: JSON Serialization for User Worlds
    serialize() {
        const data = [];
        // Save BGM as a special meta entry or property
        if (this.bgm) {
            data.push({ type: 'meta_bgm', url: this.bgm });
        }

        this.items.forEach(obj => {
            if (obj.userData && obj.userData.serial) {
                const s = obj.userData.serial;
                data.push({
                    type: s.type,
                    x: obj.position.x,
                    y: obj.position.y,
                    z: obj.position.z,
                    w: s.w, h: s.h, d: s.d, // Dimensions (if baked)
                    sx: obj.scale.x, // Scale (if not baked)
                    sy: obj.scale.y,
                    sz: obj.scale.z,
                    rx: obj.rotation.x,
                    ry: obj.rotation.y,
                    rz: obj.rotation.z,
                    color: s.color, // integer
                    flags: s.flags
                });
            }
        });
        return data;
    }

    loadFromData(data) {
        this.clear();
        if (!Array.isArray(data)) return;
        
        data.forEach(d => {
            if (d.type === 'meta_bgm') {
                this.bgm = d.url;
            } else if (d.type === 'block' || d.type === 'box') {
                const mesh = this.createBlock(d.x, d.y, d.z, d.w, d.h, d.d, d.color, d.flags);
                mesh.rotation.set(d.rx || 0, d.ry || 0, d.rz || 0);
                mesh.scale.set(d.sx || 1, d.sy || 1, d.sz || 1);
            } else if (d.type === 'sphere' || d.type === 'cylinder' || d.type === 'wedge') {
                const mesh = this.createPart(d.type, d.x, d.y, d.z, {x:d.w, y:d.h, z:d.d}, d.color, d.flags);
                mesh.rotation.set(d.rx || 0, d.ry || 0, d.rz || 0);
                mesh.scale.set(d.sx || 1, d.sy || 1, d.sz || 1);
            }
        });
    }

    addToWorld(mesh, types = ['static']) {
        this.mapGroup.add(mesh);
        this.items.push(mesh);
        if (types.includes('static')) this.collidables.push(mesh);
        if (types.includes('kill')) this.killBricks.push(mesh);
        if (types.includes('launch')) this.launchPads.push(mesh);
        if (types.includes('teleport')) this.teleporters.push(mesh);
    }

    createPart(type, x, y, z, size, color, flags = ['static']) {
        // Wrapper for shapes
        if (type === 'block' || type === 'box') {
            return this.createBlock(x, y, z, size.x, size.y, size.z, color, flags);
        }

        let geo;
        if (type === 'sphere') {
            geo = new THREE.SphereGeometry(Math.min(size.x, size.y, size.z) / 2, 16, 16);
        } else if (type === 'cylinder') {
            geo = new THREE.CylinderGeometry(size.x / 2, size.x / 2, size.y, 16);
        } else if (type === 'wedge') {
            // Wedge logic: Box with collapsed vertices
            geo = new THREE.BoxGeometry(size.x, size.y, size.z);
            boxUnwrapUVs(geo); // Apply standard box UVs before distorting
            
            const pos = geo.attributes.position;
            const wHalf = size.x / 2;
            const hHalf = size.y / 2;
            const dHalf = size.z / 2;
            
            // Iterate over vertices and collapse "Front Top" to "Front Bottom"
            // Front face is +z (dHalf). Top is +y (hHalf).
            // We want to collapse (x, +h, +d) -> (x, -h, +d)
            // Or typically Roblox wedge is: Back face vertical, Bottom flat, Hypotenuse slope.
            // If we assume Box is centered.
            // Front face (+z) vertices at Y=+hHalf should become Y=-hHalf
            
            for(let i=0; i<pos.count; i++) {
                const vy = pos.getY(i);
                const vz = pos.getZ(i);
                
                // Check if vertex is on the Front (+Z) and Top (+Y)
                if (vz > 0.1 && vy > 0.1) {
                    pos.setY(i, -hHalf); // Snap down
                }
            }
            pos.needsUpdate = true;
            geo.computeVertexNormals();
        }

        const col = new THREE.Color(color);
        const mat = new THREE.MeshStandardMaterial({ 
            map: surfaceManager.textures.studs, 
            color: col,
            roughness: 0.5 
        });

        const mesh = new THREE.Mesh(geo, mat);
        mesh.position.set(x, y, z);
        mesh.castShadow = true;
        mesh.receiveShadow = true;

        mesh.userData.serial = {
            type: type,
            w: size.x, h: size.y, d: size.z,
            color: color,
            flags: flags
        };
        
        mesh.name = type.charAt(0).toUpperCase() + type.slice(1);
        this.addToWorld(mesh, flags);
        return mesh;
    }

    createBlock(x, y, z, w, h, d, color, types = ['static']) {
        const geo = new THREE.BoxGeometry(w, h, d);
        boxUnwrapUVs(geo);
        
        const col = new THREE.Color(color);

        const studMat = new THREE.MeshStandardMaterial({ map: surfaceManager.textures.studs, color: col });
        const inletMat = new THREE.MeshStandardMaterial({ map: surfaceManager.textures.inlet, color: col });
        const sideMat = new THREE.MeshStandardMaterial({ color: col });
        
        // Top=Studs, Bottom=Inlet
        const mats = [sideMat, sideMat, studMat, inletMat, sideMat, sideMat];
        const mesh = new THREE.Mesh(geo, mats);
        mesh.position.set(x, y, z);
        
        // Save serialization data
        mesh.userData.serial = {
            type: 'block',
            w: w, h: h, d: d,
            color: color,
            flags: types
        };

        if (types.includes('spawn')) {
            mesh.name = "SpawnLocation";
            this.addSpawnDecal(mesh);
        } else {
            mesh.name = "Part";
        }

        this.addToWorld(mesh, types);
        return mesh;
    }

    addSpawnDecal(parentMesh) {
         // Decal
         const canvas = document.createElement('canvas');
         canvas.width = 64; canvas.height = 64;
         const ctx = canvas.getContext('2d');
         ctx.fillStyle = '#888'; ctx.fillRect(0,0,64,64);
         ctx.strokeStyle = '#fff'; ctx.lineWidth = 4;
         ctx.beginPath(); ctx.arc(32,32,20,0,Math.PI*2); ctx.stroke();
         const decalTex = new THREE.CanvasTexture(canvas);
         
         const decalGeo = new THREE.PlaneGeometry(4, 4);
         decalGeo.rotateX(-Math.PI/2);
         const decal = new THREE.Mesh(decalGeo, new THREE.MeshBasicMaterial({ map: decalTex, transparent:true }));
         decal.position.y = parentMesh.userData.serial.h / 2 + 0.01;
         parentMesh.add(decal);
    }

    setupBaseplate() {
        // Floor
        const base = this.createBlock(0, -2, 0, 512, 4, 512, 0x242424, ['static']);
        // Ensure the main baseplate shows up as "Baseplate" in explorer/studio
        base.name = 'Baseplate';
        
        // Spawn Location
        this.createBlock(0, 0.5, 0, 6, 1, 6, 0x888888, ['static', 'spawn']);
    }

    getSpawnPoint() {
        const spawns = this.items.filter(i => 
            i.userData.serial && i.userData.serial.flags && i.userData.serial.flags.includes('spawn')
        );
        if (spawns.length > 0) {
            // Pick random if multiple
            const s = spawns[Math.floor(Math.random() * spawns.length)];
            // Spawn above the pad
            const h = s.userData.serial.h || 1;
            // World position
            return s.position.clone().add(new THREE.Vector3(0, h/2 + 5, 0));
        }
        return new THREE.Vector3(0, 10, 0);
    }

    setupPlatform() {
        // Platform Config
        const centerSize = 256; // Studs
        const height = 2;      // Studs

        // Materials
        const centerMat = new THREE.MeshStandardMaterial({
            map: surfaceManager.textures.studs,
            color: new THREE.Color(0xffffff), 
            roughness: 0.6, metalness: 0.1
        });
        const inletMat = new THREE.MeshStandardMaterial({
            map: surfaceManager.textures.inlet,
            color: new THREE.Color(0xffffff), 
            roughness: 0.6, metalness: 0.1
        });
        const centerMats = [centerMat, centerMat, centerMat, inletMat, centerMat, centerMat];

        const rimColor = new THREE.Color(0x888888);

        const rimMat = new THREE.MeshStandardMaterial({
            map: surfaceManager.textures.studs,
            color: rimColor, roughness: 0.8
        });
        const rimInletMat = new THREE.MeshStandardMaterial({
            map: surfaceManager.textures.inlet,
            color: rimColor, roughness: 0.8
        });
        const rimMats = [rimMat, rimMat, rimMat, rimInletMat, rimMat, rimMat];

        // 1. Center Mesh
        const centerGeo = new THREE.BoxGeometry(centerSize, height, centerSize);
        boxUnwrapUVs(centerGeo);
        const centerMesh = new THREE.Mesh(centerGeo, centerMats);
        centerMesh.position.set(0, height/2, 0);
        this.addToWorld(centerMesh);

        // 2. Rim Meshes Helper
        const addRim = (w, h, d, x, y, z) => {
            const geo = new THREE.BoxGeometry(w, h, d);
            boxUnwrapUVs(geo);
            const mesh = new THREE.Mesh(geo, rimMats);
            mesh.position.set(x, y, z);
            this.addToWorld(mesh);
        };

        // Rims
        const rl = centerSize + 2;
        addRim(rl, height, 1, 0, height/2, -(centerSize+1)/2);
        addRim(rl, height, 1, 0, height/2, (centerSize+1)/2);
        addRim(1, height, centerSize, -(centerSize+1)/2, height/2, 0);
        addRim(1, height, centerSize, (centerSize+1)/2, height/2, 0);

        // Kill Part
        const kSize = 4;
        this.createBlock(10, 2 + kSize/2, 10, kSize, kSize, kSize, 0xff0000, ['static', 'kill']);

        // --- NEW CONTENT ---

        // House
        const hx = -60;
        const hz = 60;
        // Floor
        this.createBlock(hx, 1, hz, 30, 1, 30, 0x664422);
        // Walls
        this.createBlock(hx - 14, 8, hz, 2, 14, 30, 0xffffcc); // Left
        this.createBlock(hx + 14, 8, hz, 2, 14, 30, 0xffffcc); // Right
        this.createBlock(hx, 8, hz - 14, 26, 14, 2, 0xffffcc); // Back
        // Front (Doorway)
        this.createBlock(hx - 8, 8, hz + 14, 10, 14, 2, 0xffffcc);
        this.createBlock(hx + 8, 8, hz + 14, 10, 14, 2, 0xffffcc);
        this.createBlock(hx, 12, hz + 14, 6, 6, 2, 0xffffcc); // Door header
        // Roof
        const roof = this.createBlock(hx, 16, hz, 34, 2, 34, 0xcc0000);
        roof.rotation.x = 0.1;
        
        // Trampoline
        const tx = 40; const tz = 40;
        this.createBlock(tx, 0.5, tz, 12, 1, 12, 0x111111);
        this.createBlock(tx, 1.5, tz, 10, 1, 10, 0x0000ff, ['static', 'launch']);


        // Teleporter to Mega Platform
        const tp = this.createBlock(-15, 2.1, 0, 6, 0.2, 6, 0x00ff00, ['static', 'teleport']);
        tp.userData = { destination: new THREE.Vector3(1000, 5, 0), name: "Mega Platform" };

        // MEGA PLATFORM (Offset 1000)
        const ox = 1000;
        const oz = 0;

        // Main Floor (200x200)
        this.createBlock(ox, 0, oz, 200, 2, 200, 0x555555);

        // 1. CARS (Mega Platform)
        const car1 = new Vehicle(this.scene, ox + 20, 5, oz - 20, 0xff0000);
        this.vehicles.push(car1);
        
        const car2 = new Vehicle(this.scene, ox + 30, 5, oz - 20, 0x0055ff);
        this.vehicles.push(car2);

        // Also spawn a pair of nearby cars on the main platform so players can mount without teleporting.
        // These are placed on the primary platform area (near origin) for convenience.
        try {
            const localCarA = new Vehicle(this.scene, 12, 5, -12, 0x00aa00);
            this.vehicles.push(localCarA);
            const localCarB = new Vehicle(this.scene, -12, 5, -12, 0x0055ff);
            this.vehicles.push(localCarB);
        } catch (e) {
            console.warn('Failed to spawn nearby cars:', e);
        }

        // 2. CRUSHER
        // Base
        this.createBlock(ox - 40, 1, oz + 40, 20, 2, 20, 0x333333);
        // Crusher Head
        const crusher = this.createBlock(ox - 40, 15, oz + 40, 18, 10, 18, 0x222222, ['static', 'kill']);
        this.animated.push({
            mesh: crusher,
            time: 0,
            update: (dt, obj) => {
                obj.time += dt * 1.5;
                // Move between y=3 and y=25
                obj.mesh.position.y = 14 + Math.sin(obj.time) * 11;
            }
        });

        // 4. RAMP (Using steps for collision stability, as simple box collision is AABB)
        const rx = ox + 50;
        const rz = oz + 50;
        for(let i=0; i<20; i++) {
            // Ramp going up
            this.createBlock(rx, i, rz + i*2, 20, 1, 2, 0x888888);
        }
        // Jump pad at end of ramp
        this.createBlock(rx, 20, rz + 42, 20, 1, 6, 0xff00ff, ['static', 'launch']);

        // 5. SWINGSET
        const sx = ox + 20;
        const sz = oz + 60;
        // Frame
        this.createBlock(sx - 10, 15, sz, 1, 30, 1, 0x4e342e);
        this.createBlock(sx + 10, 15, sz, 1, 30, 1, 0x4e342e);
        this.createBlock(sx, 30, sz, 22, 1, 1, 0x4e342e);
        // Swing Seat
        const seat = this.createBlock(sx, 10, sz, 6, 0.5, 4, 0xff0000);
        this.animated.push({
            mesh: seat,
            time: 0,
            update: (dt, obj) => {
                obj.time += dt * 2.5;
                const angle = Math.sin(obj.time) * 0.8;
                // Pivot is at (sx, 30, sz)
                const len = 20;
                obj.mesh.position.x = sx + Math.sin(angle) * len;
                obj.mesh.position.y = 30 - Math.cos(angle) * len;
                obj.mesh.rotation.z = -angle;
            }
        });

        // 6. FLOAT ERROR TELEPORTER
        // Far out on the platform
        const fpTp = this.createBlock(ox + 90, 1.1, oz + 90, 8, 0.2, 8, 0xff00ff, ['static', 'teleport']);
        fpTp.userData = { destination: new THREE.Vector3(ox, 1000000, oz), name: "Far Lands" };
        
        // Floating Point Platform
        const fpx = ox;
        const fpy = 1000000;
        // Need to add this to world, but createBlock adds to group. 
        // Note: Rendering at 1,000,000 might cause jitter (z-fighting/precision), which is the intended effect!
        const fpGeo = new THREE.BoxGeometry(50, 2, 50);
        boxUnwrapUVs(fpGeo);
        const fpMesh = new THREE.Mesh(fpGeo, new THREE.MeshStandardMaterial({color: 0xaaaaaa, map: surfaceManager.textures.studs}));
        fpMesh.position.set(fpx, fpy - 5, oz);
        this.addToWorld(fpMesh);
    }

    setupObby() {
        // Start
        this.createBlock(0, 0, 0, 14, 1, 14, 0x00cc00);

        // Step 1
        this.createBlock(0, 0, -15, 8, 1, 8, 0xaaaaaa);

        // Step 2
        this.createBlock(0, 2, -25, 6, 1, 6, 0xaaaaaa);

        // Step 3 (Gap)
        this.createBlock(0, 4, -36, 4, 1, 4, 0xaaaaaa);

        // Step 4 (Wall Jump / High)
        this.createBlock(0, 6, -45, 4, 1, 4, 0xaaaaaa);

        // Truss/Beam
        this.createBlock(0, 6, -55, 2, 1, 10, 0x666666);
        
        // Kill obstacle on beam
        this.createBlock(0, 6.75, -55, 2, 0.5, 2, 0xff0000, ['static', 'kill']);

        // End
        this.createBlock(0, 8, -70, 15, 1, 15, 0xffff00);
        // Winner pillar
        this.createBlock(0, 12, -70, 2, 8, 2, 0xffaa00);
    }

    setupSpace() {
        // Baseplate
        this.createBlock(0, 0, 0, 80, 2, 80, 0x333333);

        // Launcher
        this.createBlock(0, 1.25, 0, 8, 0.5, 8, 0xff00ff, ['static', 'launch']);

        // High Platform
        this.createBlock(0, 400, 0, 40, 1, 40, 0xffffff);
        this.createBlock(0, 405, 0, 4, 8, 4, 0xffff00);
    }

    update(dt, camera) {
        // Keep sky-edge centered on camera so the edge effect follows the player
        if (this.skyEdge && camera) {
            this.skyEdge.position.copy(camera.position);
        }
        
        // Distant-region logic based on camera distance from world origin
        // New behavior: when the camera enters a distant zone we start a short override timer
        // so the effect persists for a configured duration even if the camera briefly moves.
        if (camera) {
            const dist = camera.position.length();
            
            // Zone thresholds
            const flickerStart = 500000;
            const blackBoxStart = 1000000;
            const colorSphereStart = 1000001;

            // Durations (seconds) for forced persistence when entering each zone
            const DURATIONS = {
                flicker: 7.0,    // stay in flicker zone for 7s
                firewall: 2.0,   // firewall of broken code visible for 2s
                colorsphere: 10.0// stay in color sphere for 10s
            };

            // Initialize override tracking fields if not present
            if (!this._zoneState) {
                this._zoneState = {
                    active: null,        // 'flicker' | 'blackbox' | 'colorsphere' | null
                    overrideUntil: 0,    // timestamp ms until which override remains
                    lastZone: null       // last computed zone from distance
                };
            }

            // Determine zone by distance
            let computedZone = null;
            if (dist > flickerStart && dist < blackBoxStart) computedZone = 'flicker';            // between flickerStart and blackBoxStart (also firewall band)
            else if (dist >= blackBoxStart && dist < colorSphereStart) computedZone = 'blackbox';  // black box region
            else if (dist >= colorSphereStart) computedZone = 'colorsphere';                      // far color sphere region
            else computedZone = 'normal';

            const now = performance.now();

            // Start override when entering a new zone (only when we weren't already overriding)
            if (this._zoneState.lastZone !== computedZone && this._zoneState.overrideUntil < now) {
                // Entered a new zone - set appropriate override duration
                if (computedZone === 'flicker') {
                    this._zoneState.active = 'flicker';
                    this._zoneState.overrideUntil = now + DURATIONS.flicker * 1000;
                } else if (computedZone === 'blackbox') {
                    this._zoneState.active = 'blackbox';
                    this._zoneState.overrideUntil = now + DURATIONS.firewall * 1000;
                } else if (computedZone === 'colorsphere') {
                    this._zoneState.active = 'colorsphere';
                    this._zoneState.overrideUntil = now + DURATIONS.colorsphere * 1000;
                } else {
                    // normal region - no override started here
                    this._zoneState.active = null;
                    // leave overrideUntil as-is if it was set
                }
            }
            // Update lastZone
            this._zoneState.lastZone = computedZone;

            // If override still valid, force zone to active override
            let effectiveZone = computedZone;
            if (this._zoneState.overrideUntil >= now && this._zoneState.active) {
                effectiveZone = this._zoneState.active;
            } else {
                // expired override
                if (this._zoneState.overrideUntil < now) {
                    this._zoneState.active = null;
                }
            }

            // Apply visual logic based on effectiveZone
            if (effectiveZone === 'flicker') {
                // fast pulsating edge darkness and occasional rapid skybox toggle
                const t = performance.now() * 0.02;
                if (this.skyEdge && this.skyEdge.material && this.skyEdge.material.uniforms) {
                    const v = 0.2 + Math.abs(Math.sin(t)) * 0.8;
                    this.skyEdge.material.uniforms.uStrength.value = v;
                    if (this.skyboxMesh) this.skyboxMesh.visible = Math.floor(performance.now() * 0.02) % 2 === 0;
                }
                if (this.blackBox) this.blackBox.visible = false;

                // Create or update the Firewall (a shader plane that rapidly cycles R/G/B)
                if (!this.blackFirewall) {
                    const fwGeo = new THREE.PlaneGeometry(100000, 40000, 1, 1);
                    const fwMat = new THREE.ShaderMaterial({
                        transparent: true,
                        depthWrite: false,
                        uniforms: {
                            uTime: { value: 0.0 },
                            uOpacity: { value: 0.85 }
                        },
                        vertexShader: `
                            varying vec2 vUv;
                            void main() {
                                vUv = uv;
                                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                            }
                        `,
                        fragmentShader: `
                            varying vec2 vUv;
                            uniform float uTime;
                            uniform float uOpacity;
                            // Rapid RGB cycling stripes
                            void main() {
                                float speed = 30.0;
                                float stripes = 120.0;
                                float t = uTime * speed;
                                float s = sin((vUv.x + t) * stripes) * 0.5 + 0.5;
                                // Compose color channels with phase offsets for R/G/B epilepsy effect
                                float r = smoothstep(0.2, 0.8, fract(s + sin(t)*0.5));
                                float g = smoothstep(0.2, 0.8, fract(s + cos(t)*0.5 + 0.33));
                                float b = smoothstep(0.2, 0.8, fract(s + sin(t*1.7)*0.5 + 0.66));
                                vec3 col = vec3(r, g, b);
                                // Add flicker by modulating alpha quickly
                                float a = uOpacity * (0.6 + 0.4 * step(0.0, sin(t * 10.0 + vUv.y * 10.0)));
                                gl_FragColor = vec4(col, a);
                            }
                        `
                    });
                    this.blackFirewall = new THREE.Mesh(fwGeo, fwMat);
                    this.blackFirewall.frustumCulled = false;
                    this.blackFirewall.renderOrder = 2000;
                    this.scene.add(this.blackFirewall);
                }

                // Position the firewall plane ahead of camera
                const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion).normalize();
                const midDist = (flickerStart + blackBoxStart) * 0.5;
                const fwPos = camera.position.clone().addScaledVector(forward, midDist - camera.position.length());
                if (!isFinite(fwPos.x) || !isFinite(fwPos.y) || !isFinite(fwPos.z)) {
                    fwPos.copy(camera.position).addScaledVector(forward, 150000);
                }
                this.blackFirewall.position.copy(fwPos);
                this.blackFirewall.lookAt(camera.position.clone());
                this.blackFirewall.visible = true;
                this.blackFirewall.material.uniforms.uTime.value = performance.now() * 0.001;

            } else if (effectiveZone === 'blackbox') {
                // Inside Black Box region: hide normal skybox and show an enclosing black cube
                if (this.skyboxMesh) this.skyboxMesh.visible = false;
                if (this.skyEdge && this.skyEdge.material && this.skyEdge.material.uniforms) {
                    this.skyEdge.material.uniforms.uStrength.value = 1.0;
                }
                if (!this.blackBox) {
                    const geo = new THREE.BoxGeometry(200000, 200000, 200000);
                    const mat = new THREE.MeshBasicMaterial({ color: 0x000000, side: THREE.BackSide });
                    this.blackBox = new THREE.Mesh(geo, mat);
                    this.blackBox.frustumCulled = false;
                    this.scene.add(this.blackBox);
                }
                if (this.blackBox) {
                    this.blackBox.position.copy(camera.position);
                    this.blackBox.visible = true;
                }
                if (this.blackFirewall) this.blackFirewall.visible = false;

            } else if (effectiveZone === 'colorsphere') {
                // Color sphere region
                if (this.blackBox) this.blackBox.visible = false;
                if (this.skyboxMesh) this.skyboxMesh.visible = false;

                if (!this.colorSphere) {
                    const outerGeo = new THREE.SphereGeometry(50000, 32, 32);
                    const outerMat = new THREE.MeshBasicMaterial({ color: 0xff66cc, side: THREE.DoubleSide });
                    this.colorSphere = new THREE.Mesh(outerGeo, outerMat);
                    this.colorSphere.frustumCulled = false;
                    this.scene.add(this.colorSphere);
                }
                if (!this.innerColorSphere) {
                    const innerGeo = new THREE.SphereGeometry(15000, 32, 32);
                    const innerMat = new THREE.MeshBasicMaterial({ color: 0x66ccff, side: THREE.DoubleSide });
                    this.innerColorSphere = new THREE.Mesh(innerGeo, innerMat);
                    this.innerColorSphere.frustumCulled = false;
                    this.scene.add(this.innerColorSphere);
                }

                const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion).normalize();
                const center = camera.position.clone().addScaledVector(forward, 200000);
                this.colorSphere.position.copy(center);
                this.innerColorSphere.position.copy(center);

                const pulse = 0.85 + Math.abs(Math.sin(performance.now() * 0.001)) * 0.3;
                this.colorSphere.scale.setScalar(pulse);
                this.innerColorSphere.scale.setScalar(0.95 + Math.abs(Math.cos(performance.now() * 0.0015)) * 0.1);

                this.innerColorSphere.material.transparent = true;
                this.innerColorSphere.material.opacity = 0.85;

                const toCenter = camera.position.distanceTo(center);
                if (toCenter < 15000) this.innerColorSphere.material.color.set(0xffffff);
                else this.innerColorSphere.material.color.set(0x66ccff);

                if (this.blackFirewall) this.blackFirewall.visible = false;

            } else {
                // Normal/default visuals
                if (this.skyboxMesh) this.skyboxMesh.visible = true;
                if (this.skyEdge && this.skyEdge.material && this.skyEdge.material.uniforms) {
                    this.skyEdge.material.uniforms.uStrength.value = 0.45;
                }
                if (this.blackBox) this.blackBox.visible = false;
                if (this.colorSphere) this.colorSphere.visible = false;
                if (this.innerColorSphere) this.innerColorSphere.visible = false;
                if (this.blackFirewall) this.blackFirewall.visible = false;
            }
        }

        // Proceed with animated objects and vehicles as before
        this.animated.forEach(anim => anim.update(dt, anim));
        this.vehicles.forEach(v => v.update(dt, this.collidables));
    }
}