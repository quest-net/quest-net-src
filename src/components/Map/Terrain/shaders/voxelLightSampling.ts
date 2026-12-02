import * as THREE from "three";

interface LightBox {
	texture: THREE.Data3DTexture | null;
	origin: THREE.Vector3;
	size: THREE.Vector3;
}

export interface VoxelLightVolumes {
	sky: LightBox;
	glow: LightBox;
}

// Empty boxes sample open sky and no glow while a terrain is loading, or when
// the performance-mode mesher omits its light field. They own no GPU textures.
const emptyBox = { texture: null, origin: new THREE.Vector3(), size: new THREE.Vector3() };
export const EMPTY_VOXEL_LIGHT: VoxelLightVolumes = { sky: emptyBox, glow: emptyBox };

export const VOXEL_LIGHT_SAMPLING = `
	struct VoxelLightBox {
		highp sampler3D texture;
		vec3 origin;
		vec3 size;
	};
	struct VoxelLightVolumes {
		VoxelLightBox sky;
		VoxelLightBox glow;
	};
	uniform VoxelLightVolumes voxelLightVolumes;

	vec3 sampleLightBox(VoxelLightBox box, vec3 p, vec3 outside) {
		vec3 offset = p - box.origin;
		if (any(lessThan(offset, vec3(0.0))) || any(greaterThanEqual(offset, box.size))) return outside;
		return textureLod(box.texture, offset / box.size, 0.0).rgb;
	}
	vec4 sampleVoxelLightVolumes(vec3 p) {
		float sky = sampleLightBox(voxelLightVolumes.sky, p, vec3(1.0)).r;
		vec3 glow = sampleLightBox(voxelLightVolumes.glow, p, vec3(0.0));
		return vec4(glow, sky);
	}
`;
